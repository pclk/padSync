import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { grade, limits, runArm, teaching, trials, untested } from "../.claude/skills/learning-eval/scripts/collect.mjs";
import { composePrompt, WORK_EXAMPLES } from "../bridge/compose";
import { defaultPlan, learningSettings } from "../src/lib/source-plan";

// The nightly comparison's budget, through its real runner and scripts/pipeline-eval.ts. Only the
// model is simulated: a `codex` on the PATH gives fixed answers and reports the use it is told to.
const codex = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
let prompt = "";
for await (const part of process.stdin) prompt += part;
const args = process.argv.slice(2);
const direct = args.includes("--ephemeral");
const has = (name) => (direct ? prompt.includes("### File: " + name) : existsSync(name));
const lines = readFileSync(process.env.STUB_NOTES, "utf8").trim().split("\\n");
const cite = ["s1"];
// Balanced checks only what is unsure or argued.
const section = (text) => ({
  body: [{ t: "say", text, cite, uncertain: true }, { t: "show", id: "s1" }],
  recall: [{ q: "What does the source say?", a: text, cite }],
  preview: { text, cite },
  activity: { reason: "Sort statements by whether they are predicates.", cite },
});
const answers = {
  "claims.json": ["check", "verdict.json", { reject: [] }],
  "week.json": ["summary", "week.json", { summary: { text: "Predicates come first, then quantifiers.", cite: ["C1", "C2"] } }],
  "source.txt": ["breakdown", "units.json", { units: lines.map((quote, i) => ({
    kind: "passage", role: "definition", level: "core", title: "Part " + (i + 1), concepts: ["C" + (i + 1)], quote })) }],
  "concepts.json": ["write", "composed.json", {
    C1: section("In short, a value for the variable settles whether a predicate is true."),
    C2: section("In short, a universal claim covers every element of its domain.") }],
};
const [what, file, answer] = answers[Object.keys(answers).find(has)] ?? ["activity", "studio.json", {}];
const text = direct && process.env.STUB_UNREADABLE === what ? "Here is the section you asked for." : JSON.stringify(answer);
if (direct) writeFileSync("final.md", text);
else writeFileSync("out/" + file, text);
appendFileSync(process.env.STUB_CALLS, JSON.stringify({ what, direct, sandbox: args[args.indexOf("--sandbox") + 1], example: prompt.includes("### Worked example") }) + "\\n");
const input = Number(process.env.STUB_INPUT);
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
console.log(JSON.stringify({ type: "turn.completed",
  usage: { input_tokens: input, cached_input_tokens: input - 1000, output_tokens: 100, reasoning_output_tokens: 0 } }));
`;
const notes = [
  "A predicate is a sentence with a variable that becomes true or false once the variable is given a value.",
  "The universal quantifier states that a property holds for every element of the domain under discussion.",
].join("\n");

const env = { ...process.env };
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "learning-eval-"));
  for (const folder of ["bin", "A", "input/Example"]) mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, "bin/codex"), codex);
  chmodSync(join(dir, "bin/codex"), 0o755);
  writeFileSync(join(dir, "input/Example/Lecture Week 01.md"), notes);
  const concepts = ["Predicates", "Universal quantifiers"].map((label, i) => ({ id: "C" + (i + 1), week: 1, label }));
  writeFileSync(
    join(dir, "A/state.json"),
    JSON.stringify({ course: "Example", weeks: [{ n: 1 }], processed: {}, concepts }),
  );
  Object.assign(process.env, {
    PATH: join(dir, "bin") + ":" + env.PATH,
    STUB_CALLS: join(dir, "calls"),
    STUB_NOTES: join(dir, "input/Example/Lecture Week 01.md"),
  });
});
afterEach(() => {
  for (const key of ["PATH", "STUB_CALLS", "STUB_NOTES", "STUB_INPUT", "STUB_UNREADABLE", "PADSYNC_QUALITY_HOME"])
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  rmSync(dir, { recursive: true, force: true });
});

type Used = Record<"calls" | "tokens" | "input" | "cached" | "output", number> & {
  steps: Record<string, { calls: number }>;
};
function arm(input: number, unreadable = "") {
  Object.assign(process.env, { STUB_INPUT: String(input), STUB_UNREADABLE: unreadable });
  const used: Record<string, Used> = {};
  return { used, done: runArm({ dir, key: "A", root: join(dir, "input"), course: "Example", used }) };
}
const calls = (): { what: string; direct: boolean; sandbox: string; example: boolean }[] =>
  existsSync(join(dir, "calls"))
    ? readFileSync(join(dir, "calls"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

it("sends one request per call and still renders a Lesson whose last call passed the limit", async () => {
  const { used, done } = arm(30_000);
  const metrics = await done;
  // The requested activity is never bought: it would need two more calls, in one arm and not the other.
  expect(calls().map((c) => c.what)).toEqual(["breakdown", "write", "summary", "check"]);
  expect(calls().every((c) => c.direct && c.sandbox === "read-only")).toBe(true);
  expect(used.A).toMatchObject({ calls: 4, tokens: 120_400, input: 120_000, cached: 116_000, output: 400 });
  expect(used.A.tokens).toBeGreaterThan(limits.tokens);
  expect(used.A.steps.pages.calls).toBe(0);
  expect(metrics.metrics.written).toBe(2);
  // What is graded is written as the app writes when a course doesn't choose.
  expect(metrics.teaching).toBe(learningSettings(defaultPlan).teaching);
  expect(teaching).toBe(metrics.teaching);
  expect(JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"))).toEqual({ limits, arms: used });
}, 30_000);

it("fails an arm that a limit cut short, saying what stopped and everything it used", async () => {
  const { used, done } = arm(60_000);
  await expect(done).rejects.toThrow(
    'Arm A stopped at the evaluation token limit before "Week 1: write the week\'s summary" · ' +
      "2 of 12 calls · 120,200 of 120,000 tokens, 118,000 of them cached input",
  );
  expect(calls().map((c) => c.what)).toEqual(["breakdown", "write"]);
  expect(JSON.parse(readFileSync(join(dir, "usage.json"), "utf8")).arms).toEqual(used);
  expect(existsSync(join(dir, "A-pages.log"))).toBe(false);
}, 30_000);

it("asks again with files after an unreadable direct reply, on the same allowance", async () => {
  const { used, done } = arm(10_000, "write");
  expect((await done).metrics.written).toBe(2);
  expect(calls().map((c) => [c.what, c.direct])).toEqual([
    ["breakdown", true],
    ["write", true],
    ["write", false],
    ["summary", true],
    ["check", true],
  ]);
  expect(used.A).toMatchObject({ calls: 5, tokens: 50_500 });
  rmSync(join(dir, "calls"));
  rmSync(join(dir, "A/cache"), { recursive: true });
  // The reply that couldn't be read spent the allowance, so the second try is refused like any other call.
  writeFileSync(
    join(dir, "A/state.json"),
    readFileSync(join(dir, "A/state.json"), "utf8").replace(/"processed": ?\{[^}]*\}/, '"processed":{}'),
  );
  await expect(arm(60_000, "write").done).rejects.toThrow('token limit before "Week 1: write C1, C2"');
  expect(calls().map((c) => [c.what, c.direct])).toEqual([
    ["breakdown", true],
    ["write", true],
  ]);
}, 60_000);

it("shares the passage selection but makes both writers and reviewers work independently", async () => {
  process.env.STUB_INPUT = "5000";
  const used: Record<string, Used> = {};
  const options = { dir, root: join(dir, "input"), course: "Example", used, shareSelection: true };
  const a = await runArm({ ...options, key: "A" });
  const b = await runArm({ ...options, key: "B", flags: trials[0].flags });
  expect(a.metrics.written).toBe(2);
  expect(b.metrics.written).toBe(2);
  expect(calls().map((c) => c.what)).toEqual(["breakdown", "write", "summary", "check", "write", "summary", "check"]);
  // The one difference: the candidate's writer isn't given the app's rule on examples.
  expect(calls().filter((c) => c.what === "write").map((c) => c.example)).toEqual([true, false]);
  expect(used.A.tokens + used.B.tokens).toBe(7 * 5100);
  expect(used.B.steps.process).toBeUndefined();
}, 30_000);

it("says when a pair can't show whether the trial's change helps", () => {
  const [example, practice, effort] = trials;
  const used = (breakdown: number) => ({ steps: { process: { phases: { breakdown: { calls: breakdown } } } } });
  const worked = "<h4>Worked example: two arrows</h4><p>Take (1, 2).</p>";
  // The app's own version has the rule here, so it is the one that has to have an example.
  expect(untested(example, { baseline: worked, candidate: "<p>Words.</p>" }, used(0))).toBeUndefined();
  expect(untested(example, { baseline: "<p>A worked example would help.</p>", candidate: worked }, used(0))).toBe("the version told to work examples has none");
  expect(untested(practice, { baseline: "", candidate: '<p class="q"><span class="tag">AI practice</span> Why?</p>' }, used(0))).toBeUndefined();
  expect(untested(practice, { baseline: '<span class="tag">AI practice</span>', candidate: "" }, used(0))).toMatch(/asks nothing/);
  // A reading setting changes nothing when no passages are picked.
  expect(untested(effort, { baseline: "", candidate: "" }, used(1))).toBeUndefined();
  expect(untested(effort, { baseline: "", candidate: "" }, { steps: { process: {} } })).toMatch(/no passages/);
});

it("grades an untested pair and records that it proves nothing about the trial", () => {
  process.env.PADSYNC_QUALITY_HOME = dir;
  const arm = { accuracy: 2, coverage: 2, teaching: 1, practice: 1, readability: 2, factualError: false, correct: { C1: true, C2: true }, reason: "Slides 1 to 3" };
  const graded = (over: object) => {
    writeFileSync(join(dir, "experiment.json"), JSON.stringify({ baseline: "A", candidate: "B", usage: { A: 1000, B: 1000 }, worse: [], ...over }));
    return grade({ dir }, { family: "claude", model: "opus", A: arm, B: arm });
  };
  const scored = "Baseline 85/100 · candidate 85/100 · advisory only · uncalibrated";
  expect(graded({})).toMatchObject({ verdict: "advisory only · uncalibrated", summary: scored });
  const none = "the version told to work examples has none";
  expect(graded({ untested: none, worse: ["C1 lost its example"] })).toMatchObject({
    verdict: "not tested", rows: { A: { points: 85 } }, summary: `${scored} · structural regressions · review required · not tested, ${none}`,
  });
});

it("takes the whole rule out of the writer's prompt, in every mode", () => {
  for (const mode of ["balanced", "learning", "faithful"] as const) for (const lecture of [undefined, "flexible", "fixed"] as const) {
    const prompt = composePrompt("concepts.json", mode, false, false, true, undefined, false, lecture);
    expect(prompt.split(WORK_EXAMPLES + "\n\n")).toHaveLength(2);
    expect(prompt.replace(WORK_EXAMPLES, "")).not.toContain("### Worked example");
  }
});
