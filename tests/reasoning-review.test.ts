import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { needsReview, verifyClaims, writeForYou, writeWeek } from "../bridge/compose";
import { reasoningRisk } from "../bridge/reasoning-review";
import type { AgentTask } from "../bridge/pipeline";
import type { PageUnit } from "../bridge/pages";

const concept = { id: "C1", week: 1, label: "Proofs" };
const passage: PageUnit = {
  id: "u1", kind: "passage", sourceId: "a", sourcePath: "notes.pdf",
  sourceName: "notes.pdf", page: 1, sourceClass: "readable",
  concepts: ["C1"], quote: "An even integer is a multiple of two.",
};
const proof = "Proof by contradiction. Suppose n is odd and write n = 2k. Hence n is even.";
const simple = "An even number is divisible by two.";
const say = (text: string) => ({ t: "say", text, cite: ["s1"] });
const taskOptions = (agent: AgentTask) => ({
  concepts: [concept], tree: new Map([[concept.id, concept]]), units: () => [passage],
  teaching: "balanced" as const, agent, cacheDir, label: "Test", warnings: [] as string[], progress: () => {},
});
let cacheDir: string;
beforeEach(async () => { cacheDir = await mkdtemp(join(tmpdir(), "padsync-reasoning-")); });
afterEach(async () => { await rm(cacheDir, { recursive: true, force: true }); });

describe("targeted checks", () => {
  it.each([
    "Base case n=1. Induction hypothesis P(k). Thus P(k+1).",
    "Proof. Take an arbitrary element of S.",
    "To prove this, suppose the converse holds.",
    "Since ∀x ∃y P(x,y), then ∃y ∀x P(x,y).",
    "A \\Rightarrow B \\Rightarrow C",
    "True or false: a product of elementary matrices is elementary. False. Scale different rows.",
    "No single row operation changes both diagonal entries of the identity.",
    "Differentiate implicitly to obtain y' = 1/(x-y).",
    "y'' = -10/(x+5)^3",
    "Squaring both sides gives x = 2.",
    "x = a = b = c = d = e",
  ])("routes %s to review", text => {
    expect(needsReview({ key: "k", origin: "derived", text, cites: [] })).toBe(true);
  });

  it.each([
    "Read the proof later.", "The derivative of x² is 2x.", "f'(x)=3x²+2x+1.",
    "Use the quotient rule. ".repeat(60), "The theorem is in the notes.",
  ])("skips routine prose and calculations", text => {
    expect(needsReview({ key: "k", text, origin: "derived", cites: [{ source: "s", text: proof }] })).toBe(false);
  });

  it("distinguishes an implicit calculation in notation from routine derivative mentions", () => {
    const question = "Given xy - ln y = 1, find dy/dx.";
    expect(reasoningRisk({ question, text: question + "\ny + xy' - y'/y = 0, so y' = y²/(1-xy)." })).toBe("implicit or higher derivative");
    expect(reasoningRisk({ text: "The review starts with f(x)=x² and includes a second derivative of y=x/(x+5)." })).toBeUndefined();
    const chain = "Differentiate y=tan(t³+2t).";
    expect(reasoningRisk({ question: chain, text: chain + " dy/du=sec² u, du/dt=3t²+2, so dy/dt=sec²(u)(3t²+2)." })).toBeUndefined();
    const power = "Differentiate y = x^x.";
    expect(reasoningRisk({ question: power, text: power + " ln y = x ln x, y' = x^x(1+ln x)." })).toBe("domain or cases");
  });

  it("recognizes arguments cited to a proof even without the word proof", () => {
    expect(reasoningRisk({ proofSource: true, text: "Let k be arbitrary. Thus P(k)." })).toBe("proof");
  });

  it.each(["balanced", "learning"] as const)("checks only the argument in %s and remembers the rejection", async teaching => {
    const calls: string[] = [];
    const options = { ...taskOptions(async task => {
      calls.push(task.phase!);
      if (task.phase === "write") return { C1: { body: [say(simple), say(proof)] } };
      const { claims } = JSON.parse(String(task.files["claims.json"]));
      expect(claims).toEqual([expect.objectContaining({ key: "C1/body/1", text: proof, reasoning: "proof" })]);
      expect(task.reviewEffort).toBe("medium");
      expect(task.prompt(".")).toContain("counterexample");
      return { accept: [], reject: [{ key: "C1/body/1", why: "Assumes an odd integer is even." }] };
    }), teaching };
    for (let i = 0; i < 2; i++) {
      const result = await writeWeek(options);
      expect(result.composed.get("C1")?.body).toEqual([{ ...say(simple), cite: ["u1"] }]);
      expect(result.concepts[0].rejected[0].why).toContain("odd integer");
    }
    expect(calls).toEqual(["write", "check"]);
  });

  it("separates a math-only check from a failing image check, then retries only the latter", async () => {
    const image: PageUnit = { ...passage, kind: "figure", visual: "question", quote: "", image: "data:image/jpeg;base64,YQ==" };
    const calls: string[] = [];
    const options = { ...taskOptions(async task => {
      if (task.phase === "write") return { C1: { body: [
        { ...say("y'' = 2"), origin: "derived", question: "For y = x² find the second derivative." },
        { ...say(proof), uncertain: true }, say(simple),
      ] } };
      const { claims } = JSON.parse(String(task.files["claims.json"]));
      expect(claims).toHaveLength(1);
      calls.push(claims[0].key);
      if (task.images?.length) {
        expect(claims[0].reasoningOnly).toBe(false);
        expect(claims[0].cites).toHaveLength(1);
        if (calls.length === 2) throw Error("image unavailable");
      } else {
        expect(claims[0].text).toContain("For y = x²");
        expect(claims[0].reasoningOnly).toBe(true);
        expect(claims[0].cites).toEqual([]);
      }
      return { accept: [claims[0].key], reject: [] };
    }), units: () => [image], inspect: async () => Buffer.from([1]) };
    expect((await writeWeek(options)).composed.get("C1")?.body).toHaveLength(2);
    expect((await writeWeek(options)).composed.get("C1")?.body).toHaveLength(3);
    expect(calls).toEqual(["C1/body/0", "C1/body/1", "C1/body/1"]);
  });

  it("cannot treat an omitted, duplicate or contradictory verdict as a pass", async () => {
    const claim = { key: "k", text: proof, cites: [], reasoning: "proof" as const, reasoningOnly: true };
    const check = (agent: AgentTask) => verifyClaims({ cacheDir, agent }, "test", [claim]);
    await verifyClaims({ cacheDir, agent: async () => ({ reject: [] }) }, "test", [{ key: "k", text: proof, cites: [] }]);
    await expect(check(async () => ({ reject: [] }))).rejects.toThrow("incomplete");
    await expect(check(async () => ({ accept: ["k", "k"], reject: [] }))).rejects.toThrow();
    await expect(check(async () => ({ accept: ["k"], reject: [{ key: "k" }] }))).rejects.toThrow();
    const ok = vi.fn(async () => ({ accept: ["k"], reject: [] }));
    await check(ok);
    await check(ok);
    expect(ok).toHaveBeenCalledOnce();
  });

  it("rechecks an exact previous draft once without rewriting it or trusting stale approvals", async () => {
    const writer = taskOptions(async task => {
      if (task.phase === "check") return { reject: [] };
      if (task.phase === "summary") return { summary: { text: simple, cite: ["C1"] } };
      return { C1: { body: [{ t: "show", id: "s1" }, say(proof)], preview: { text: simple, cite: ["s1"] } } };
    });
    // Seed the previous key using a supplied statement which passed its old source check.
    const reviewer = "r";
    const previous = await writeWeek({ ...writer, teaching: undefined, reviewer: JSON.stringify(["teaching-v4", "balanced", reviewer]) });
    expect(previous.composed.get("C1")?.body).toHaveLength(2);
    const calls: string[] = [];
    const options = { ...taskOptions(async task => {
      calls.push(task.phase!);
      return { reject: [{ key: "C1/body/1", why: "assumes conclusion" }] };
    }), reviewer };
    expect((await writeWeek({ ...options, cacheOnly: true })).missing).toContain("C1");
    expect(calls).toEqual([]);
    const updated = await writeWeek(options);
    expect(updated.composed.get("C1")?.body).toHaveLength(1);
    expect(updated.week.summary?.text).toBe(simple);
    expect((await writeWeek(options)).concepts[0].cached).toBe(true);
    expect(calls).toEqual(["check"]);
  });

  it("keeps ordinary For-you advice and retries a missing proof verdict", async () => {
    let attempt = 0;
    const options = { ...taskOptions(async task => {
      if (task.phase === "personal") return { C1: { body: [say(simple), say(proof)] } };
      return { reject: [], accept: attempt++ ? ["C1/body/1"] : [] };
    }), study: { C1: { gaps: [{ text: "What is even?", at: 1 }], questions: [] } } };
    expect((await writeForYou(options)).get("C1")?.body).toHaveLength(1);
    expect((await writeForYou(options)).get("C1")?.body).toHaveLength(2);
  });
});

it("rechecks missing premises against the original, retaining only valid reasoning", async () => {
  const image: PageUnit = { ...passage, kind:"figure", visual:"page", image:"data:image/jpeg;base64,YQ==", quote:"" };
  const setup = "Step 1. Let W be the even integers.";
  const valid = "Step 2. To prove closure, suppose a=2k and b=2m. Hence a+b=2(k+m) belongs to W.";
  const invalid = "Step 3. To prove closure, suppose a is even. Hence a+1 belongs to W.";
  const calls:string[] = [];
  const options = {...taskOptions(async task => {
    if (task.phase === "write") return {C1:{body:[say(setup),say(valid),say(invalid)]}};
    const {claims} = JSON.parse(String(task.files["claims.json"]));
    calls.push(task.images?.length ? "original" : "text");
    expect(claims[0].context).toEqual([setup]);
    if (!task.images?.length) return {accept:[],reject:claims.map(({key}:{key:string})=>({key,why:"Missing givens"}))};
    expect(claims[0].reasoningOnly).toBe(false);
    return {accept:[claims[0].key],reject:[{key:claims[1].key,why:"An even number plus one is odd."}]};
  }), units:()=>[image],inspect:async()=>Buffer.from("source")};
  const result = await writeWeek(options);
  expect(calls).toEqual(["text","original"]);
  expect(result.composed.get("C1")?.body).toMatchObject([{text:setup},{text:valid}]);
});

it("keys reasoning verdicts by preceding givens", async () => {
  const agent = vi.fn(async()=>({accept:["k"],reject:[]}));
  for (const premise of ["Let a be even.","Let a be odd.","Let a be even."])
    await verifyClaims({cacheDir,agent},"Review",[{key:"k",text:proof,reasoning:"proof",context:[premise],cites:[]}]);
  expect(agent).toHaveBeenCalledTimes(2);
});
