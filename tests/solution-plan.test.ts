// @vitest-environment jsdom
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  cachedPlan, collectPlans, contentHash, ensureSolutionPlan, parseSolutionPlan, planFile, planHash, PLAN_REQUEST_FILE, splitMoves, wantsPlan,
  type ProblemSolutionPlan,
} from "@/lib/solution-plan";
import { planCacheKey, readCachedPlan, validPlan, writeCachedPlan } from "../bridge/solution-plans";
import { dialogueParts } from "../bridge/lib";
import { speakable } from "../bridge/speech-text";
import type { SectionEntity } from "@/lib/types";

// A problem's hidden solution plan (src/lib/solution-plan.ts): asked of the Mac once per problem and
// content, cached on the device and on the Mac (bridge/solution-plans.ts), given to the tutor as a
// hidden reference, and its moves marked done from the tutor's unspoken metadata.

const PLAN_JSON = JSON.stringify({
  keyMoves: [
    { id: "m1", label: "Write n = 2k + 1", warrant: "n is odd, by definition of odd" },
    { id: "m2", label: "Expand the square", warrant: "algebra", commonTraps: ["forgetting the cross term"] },
    { id: "m1", label: "Factor out 2", warrant: "distributivity" },
  ],
  canonicalSolution: "n^2 = 4k^2 + 4k + 1 = 2(2k^2 + 2k) + 1, which is odd.",
});
const section = (over: Partial<SectionEntity["data"]> = {}) =>
  ({ id: "sec1", notebookId: "nb1", kind: "section", parentId: "", hlc: "", deleted: 0, dirty: 0, data: { kind: "problem", title: "Q1", blocks: [{ type: "markdown", text: "Prove that n^2 is odd when n is odd." }], solution: "Write n = 2k+1 …", template: "dots", minHeight: 1032, order: 1, createdAt: 0, tags: ["diagnostic", "C2"], ...over } }) as unknown as SectionEntity;

beforeEach(() => localStorage.clear());

describe("the plan", () => {
  it("parses the Mac's JSON, keeping ids unique", () => {
    const p = parseSolutionPlan(PLAN_JSON, "sec1", "C2")!;
    expect(p.keyMoves.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(p).toMatchObject({ problemId: "sec1", conceptId: "C2" });
    expect(parseSolutionPlan("{}", "x", "y")).toBeNull();
    expect(parseSolutionPlan("not json", "x", "y")).toBeNull();
  });

  it("is only for problem pages about a concept", () => {
    expect(wantsPlan(section(), "C2")).toBe(true);
    expect(wantsPlan(section({ kind: undefined }), "C2")).toBe(false);
    expect(wantsPlan(section(), null)).toBe(false);
  });

  it("changes hash with the problem or its solution", () => {
    expect(planHash(section())).toBe(planHash(section()));
    expect(planHash(section({ solution: "other" }))).not.toBe(planHash(section()));
    expect(contentHash("a")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("asking for it", () => {
  it("sends one background job per problem and content, then keeps its result on the device", async () => {
    const sent: { notebookId: string; files: { path: string; text?: string }[] }[] = [];
    const submit = async (b: unknown) => (sent.push(b as never), { id: `job${sent.length}` });
    expect(await ensureSolutionPlan(section(), "C2", submit, 1000)).toBeNull();
    expect(await ensureSolutionPlan(section(), "C2", submit, 2000)).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0].notebookId).toBe("plan:nb1");
    expect(sent[0].files.map((f) => f.path)).toEqual(["problem.md", "solution.md", PLAN_REQUEST_FILE]);
    const get = async () => ({ ok: true, job: { status: "done", resultFiles: [{ path: "out/solution-plan.json", text: PLAN_JSON }] } });
    expect(await collectPlans(get, 3000)).toEqual(["sec1"]);
    expect(cachedPlan(section())?.keyMoves).toHaveLength(3);
    // Edited since: the plan no longer fits, and another is asked for.
    expect(cachedPlan(section({ solution: "changed" }))).toBeNull();
    await ensureSolutionPlan(section({ solution: "changed" }), "C2", submit, 4000);
    expect(sent).toHaveLength(2);
  });

  it("is served from the Mac's cache by problem and hash", async () => {
    const root = mkdtempSync(join(tmpdir(), "padsync-plans-"));
    const files = [{ path: PLAN_REQUEST_FILE, mime: "application/json", text: JSON.stringify({ problemId: "sec1", hash: planHash(section()) }) }];
    const key = planCacheKey(files)!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(planCacheKey([{ ...files[0], text: JSON.stringify({ problemId: "../../x", hash: "zz" }) }])).toBeNull();
    expect(planCacheKey([])).toBeNull();
    expect(await readCachedPlan(key, root)).toBeNull();
    expect(await writeCachedPlan(key, "{\"keyMoves\": []}", root)).toBe(false);
    expect(await writeCachedPlan(key, PLAN_JSON, root)).toBe(true);
    expect(await readCachedPlan(key, root)).toBe(PLAN_JSON);
    expect(await readCachedPlan("../etc/passwd", root)).toBeNull();
    expect(validPlan(PLAN_JSON)).toBe(true);
  });
});

describe("for the tutor", () => {
  const plan = parseSolutionPlan(PLAN_JSON, "sec1", "C2") as ProblemSolutionPlan;

  it("is a hidden reference in the static part of a spoken turn's prompt", () => {
    const f = planFile(plan);
    expect(f.text).toMatch(/^# Hidden solution plan/);
    expect(f.text).toMatch(/Never read this out/);
    expect(f.text).toContain("m2: Expand the square. Why it holds: algebra Traps: forgetting the cross term.");
    const a = dialogueParts("first", [{ path: f.path, text: f.text! }, { path: "notebook.md", text: "Q1" }]);
    const b = dialogueParts("second", [{ path: "notebook.md", text: "Q1" }, { path: f.path, text: f.text! }]);
    expect(a.prefix).toBe(b.prefix);
    expect(a.prefix).toContain("Hidden solution plan");
    expect(a.tail).not.toContain("Hidden solution plan");
  });

  it("reads the moves done from the reply's block, which is never spoken", () => {
    const reply = "Right, that's the substitution.\n```padsync-moves\n{\"done\": [\"m1\", \"m1\", 7]}\n```";
    expect(splitMoves(reply)).toEqual({ text: "Right, that's the substitution.", done: ["m1"] });
    expect(splitMoves("```padsync-moves\n{\"do").done).toEqual([]);
    expect(speakable(reply).trim()).toBe("Right, that's the substitution.");
  });
});

describe("the hint card with a plan", () => {
  const plan = parseSolutionPlan(PLAN_JSON, "sec1", "C2") as ProblemSolutionPlan;
  const mount = async (props: Record<string, unknown>) => {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { HintCard } = await import("@/components/chat/HintCard");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(HintCard, props as never)));
    const click = async (sel: string) => act(async () => (host.querySelector(sel) as HTMLButtonElement).click());
    return { host, click, unmount: () => act(async () => root.unmount()) };
  };

  it("reveals one key move at a time, never a later one or the solution", async () => {
    const { host, click, unmount } = await mount({ plan, done: ["m1"] });
    const text = () => host.textContent ?? "";
    // m1 was made (the tutor said so); m2 and m3 are hidden pills.
    expect([...host.querySelectorAll("[data-move]")].map((e) => e.getAttribute("data-move-state"))).toEqual(["done", "hidden", "hidden"]);
    expect(text()).toContain("Write n = 2k + 1");
    expect(text()).not.toContain("Expand the square");
    expect(text()).not.toContain("Factor out 2");
    expect(text()).not.toContain("which is odd");
    await click("[data-reveal-next]");
    expect(text()).toContain("Expand the square");
    expect(text()).not.toContain("Factor out 2");
    expect(host.querySelector("[data-reveal-solution]")).toBeNull();
    await click("[data-reveal-next]");
    expect(text()).toContain("Factor out 2");
    expect(host.querySelector("[data-reveal-next]")).toBeNull();
    expect(text()).not.toContain("which is odd");
    // The full solution only after its own confirmed reveal.
    await click("[data-reveal-solution]");
    expect(text()).not.toContain("which is odd");
    await click("[data-confirm-solution]");
    expect(host.querySelector("[data-canonical-solution]")?.textContent).toContain("which is odd");
    await unmount();
  });

  it("falls back to the hint ladder when there's no plan yet, and shows both when there are", async () => {
    const ladder = { groundedIn: "", steps: [{ level: 1, kind: "question" as const, prompt: "What is odd?" }, { level: 2, kind: "nudge" as const, prompt: "Square it" }] };
    const alone = await mount({ ladder, plan: null });
    expect(alone.host.querySelector("[data-moves-panel]")).toBeNull();
    expect(alone.host.textContent).toContain("What is odd?");
    expect(alone.host.textContent).not.toContain("Square it");
    await alone.unmount();
    const both = await mount({ ladder, plan });
    expect(both.host.querySelector("[data-moves-panel]")).not.toBeNull();
    expect(both.host.textContent).toContain("What is odd?");
    await both.unmount();
  });
});
