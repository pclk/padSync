import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runPipeline, type AgentTask } from "../bridge/pipeline";
import { sectionsOf } from "../bridge/judge";
import { metricsOf } from "../bridge/report";

// Both runs see the same file and tree. Only the simulated reader changes.
// Use the real checks, Lesson writer, renderer and CLI, with no model or human scores.
const examples = [
  { kind: "passage", role: "definition", concepts: ["C5.1"], quote: "A relation is reflexive when every element is related to itself." },
  { kind: "problem", concepts: ["C5.1"], quote: "Is strict inequality reflexive on the integers?", solution: "No. Zero is not strictly less than itself." },
  { kind: "passage", role: "definition", concepts: ["C5.2"], quote: "A partition divides a set into disjoint nonempty subsets." },
];

async function render(root: string, omit: boolean) {
  const course = "Example";
  const text = examples.flatMap(u => u.solution ? [u.quote, u.solution] : [u.quote]).join("\n");
  await mkdir(join(root, course), { recursive: true });
  await writeFile(join(root, course, "notes.md"), text);
  const agent: AgentTask = async ({ outFile, files }) => {
    if (outFile === "units.json") return { units: omit ? examples.slice(0, 1) : examples };
    if (outFile === "composed.json") {
      const topics = JSON.parse(String(files["concepts.json"])) as { concept: string; sources: { id: string }[] }[];
      return Object.fromEntries(topics.map(c => [c.concept, { body: [{ t: "show", id: c.sources[0].id }] }]));
    }
    if (outFile === "week.json") return {};
    if (outFile === "verdict.json") return { reject: [] };
    throw new Error("Unexpected task " + outFile);
  };
  const result = await runPipeline({
    version: 1, step: "process", course, weeks: [{ n: 5 }],
    concepts: [{ id: "C5.1", label: "Reflexivity", week: 5 }, { id: "C5.2", label: "Partitions", week: 5 }],
    sources: [{ id: "s", path: "notes.md", name: "notes.md", state: "new", class: "readable",
      fingerprint: createHash("sha256").update(text).digest("hex"), modifiedAt: 0 }],
  }, { root, agent, extract: async () => [text], progress: () => {} });
  expect(result.failed).toEqual([]);
  const page = result.pages.find(p => p.kind === "reference")!;
  const sections = sectionsOf(page.html);
  expect(sections.map(s => s.concept)).toEqual(omit ? ["C5.1"] : ["C5.1", "C5.2"]);
  const metrics = metricsOf(result.report!);
  expect(metrics.written).toBe(sections.length);
  await writeFile(join(root, "metrics.json"), JSON.stringify({ course, step: result.step, report: result.report, metrics }));
  await writeFile(join(root, "result.json"), JSON.stringify(result));
}

function compare(...args: string[]) {
  const result = spawnSync(process.execPath, ["scripts/pipeline-eval.ts", "compare", ...args], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).not.toContain("Cannot compare:");
  return result;
}

it("replays a Lesson omission through the CLI, with no approval or usage inferred", async () => {
  const root = await mkdtemp(join(tmpdir(), "padsync-lesson-eval-"));
  try {
    const a = join(root, "baseline"), b = join(root, "candidate");
    await render(a, false);
    await render(b, true);
    const diff = compare(a, b);
    expect(diff.status).toBe(1);
    expect(diff.stdout).toContain("C5.1 Reflexivity: lost a worked example, a problem to practise");
    expect(diff.stdout).toContain("C5.2 Partitions: missing from candidate (previously written)");
    expect(diff.stdout).toContain("Structural checks only");
    const json = compare(a, join(b, "result.json"), "--json");
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      baseline: { metrics: { written: 2, coverage: { practice: 0.5 } } },
      candidate: { metrics: { written: 1, coverage: { practice: 0 } }, usage: { tokens: null, calls: null } },
      judged: null, exitCode: 1,
    });
    const same = compare(a, join(a, "result.json"));
    expect(same.status).toBe(0);
    await writeFile(join(a, "judge.json"), "{}");
    const missing = compare(a, join(a, "result.json"));
    expect(missing.status).toBe(2);
    expect(missing.stdout).toContain("Missing or invalid baseline judgements for C5.1, C5.2");
    expect(missing.stdout).not.toContain("No regressions");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
