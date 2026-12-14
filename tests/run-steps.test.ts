import { describe, expect, it, vi } from "vitest";
import { describeOutput, phaseOf, StepLog, tail, type RunStep as BridgeStep } from "../bridge/steps";
import { stageUsage } from "../src/lib/pipeline-workspace";
import { groupSteps, lastLine, mergeSteps, stepParent, type RunStep } from "../src/lib/run-steps";

// A course run's AI steps (src/lib/run-steps.ts, bridge/steps.ts): the Mac sends them as they stream,
// and the Sources page groups them by stage. The Worker's side: tests/worker-run-steps.test.ts.

const step = (id: string, o: Partial<RunStep> = {}): RunStep => ({
  id, title: `step ${id}`, agent: "claude", account: "claude", model: "opus", status: "done", createdAt: 1000 + Number(/\d+/.exec(id)![0]), ...o,
});

describe("the Mac's step log", () => {
  it("sends a step as it starts, streams its thinking, and adds what code kept", async () => {
    vi.useFakeTimers();
    try {
      const posts: BridgeStep[][] = [];
      const log = new StepLog({ post: async (s) => void posts.push(structuredClone(s)), log: () => {}, model: { agent: "claude", account: "claude", model: "opus", effort: "high" } });
      const id = log.start({ title: "Pick passages from L09.pdf", inputs: { "source.txt": "x".repeat(500), "page-1.jpg": new Uint8Array(40) } });
      expect(id).toBe("a1");
      await vi.advanceTimersByTimeAsync(0);
      expect(posts[0][0]).toMatchObject({ id: "a1", phase: "breakdown", status: "running", effort: "high", inputs: [{ name: "source.txt", chars: 500 }, { name: "page-1.jpg", chars: 40 }] });
      log.thinking(id, "The definition is on page 3");
      log.thinking(id, "The definition is on page 3. Then a theorem");
      await vi.advanceTimersByTimeAsync(1000);
      // Throttled: one send for both changes.
      expect(posts).toHaveLength(2);
      expect(posts[1][0].thinking).toBe("The definition is on page 3. Then a theorem");
      log.finish(id, { status: "done", raw: { units: [1, 2, 3], events: [] } });
      log.outcome("Pick passages from L09.pdf", "**Kept** 3 units");
      await log.close();
      const last = posts.at(-1)!.find((s) => s.id === "a1")!;
      expect(last).toMatchObject({ status: "done", outcome: "**Kept** 3 units" });
      expect(last.output).toContain("units: 3 · events: 0");
      expect(last.endedAt).toBeGreaterThanOrEqual(last.startedAt!);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends at most a dozen steps per request", async () => {
    const posts: BridgeStep[][] = [];
    const log = new StepLog({ post: async (s) => void posts.push(s), log: () => {}, model: { agent: "codex", account: "codex", model: "gpt" } });
    for (let i = 0; i < 30; i++) log.start({ title: `Read the maths: L${i}.pdf, page 1` });
    await log.close();
    expect(posts.every((p) => p.length <= 12)).toBe(true);
    expect(new Set(posts.flat().map((s) => s.id)).size).toBe(30);
  });

  it("turns itself off against a padSync that doesn't take steps, and retries other failures", async () => {
    const notes: string[] = [];
    let calls = 0;
    const old = new StepLog({ post: async () => { calls++; throw Object.assign(new Error("not found"), { status: 404 }); }, log: (l) => notes.push(l), model: { agent: "claude", account: "claude", model: "opus" } });
    old.start({ title: "Draft the concept tree" });
    await old.close();
    old.start({ title: "again" });
    await old.close();
    expect(calls).toBe(1);
    expect(notes[0]).toMatch(/doesn't take a run's steps yet/);

    let fail = true;
    const sent: string[] = [];
    const flaky = new StepLog({ post: async (s) => { if (fail) { fail = false; throw new Error("offline"); } sent.push(...s.map((x) => x.id)); }, log: () => {}, model: { agent: "claude", account: "claude", model: "opus" } });
    flaky.start({ title: "Draft the concept tree" });
    await flaky.close();
    await flaky.close();
    expect(sent).toEqual(["a1"]);
  });

  it("keeps the end of long thinking and the start of long output, and names phases from labels", () => {
    expect(tail("abcdef", 4)).toBe("…def");
    const out = describeOutput({ concepts: Array.from({ length: 3000 }, (_, i) => ({ id: `C${i}`, label: "x".repeat(10) })) });
    expect(out.length).toBeLessThanOrEqual(12_000);
    expect(out).toMatch(/^concepts: 3000/);
    expect(out).toContain("…(cut here)");
    expect(describeOutput(null)).toBe("It wrote nothing.");
    expect(phaseOf("Week 5: check 12 written claims against the sources")).toBe("check");
    expect(phaseOf("Week 5: write C5.1, C5.2")).toBe("write");
    expect(phaseOf("Read the maths again, to compare: L09.pdf, page 3")).toBe("maths");
    expect(phaseOf("Map Rosen.pdf, pages 1–120, to the syllabus")).toBe("outline");
    expect(phaseOf("Tidy 3 lecture clips for Week 5")).toBe("clips");
  });
});

describe("the Sources page's grouping", () => {
  it("nests sub-agents under their step and groups steps by stage in the order reached", () => {
    const steps = [
      step("a1", { phase: "breakdown", startedAt: 0, endedAt: 10_000 }),
      step("a2", { phase: "write", startedAt: 10_000, endedAt: 20_000 }),
      step("a3", { phase: "check", startedAt: 20_000, endedAt: 25_000 }),
      step("a3t1", {}),
      step("a4", { phase: "write", status: "running", startedAt: 25_000 }),
      step("a5", { phase: "check", status: "error", startedAt: 26_000, endedAt: 27_000 }),
    ];
    const groups = groupSteps(steps, 30_000);
    expect(groups.map((g) => g.phase)).toEqual(["breakdown", "write", "check"]);
    const write = groups[1];
    expect(write.steps.map((s) => s.id)).toEqual(["a2", "a4"]);
    expect(write.running).toBe(1);
    expect(write.ms).toBe(20_000);
    expect(groups[2].steps[0].subagents.map((s) => s.id)).toEqual(["a3t1"]);
    expect(groups[2].failed).toBe(1);
    expect(stepParent("a12t3")).toBe("a12");
    expect(stepParent("a12")).toBeNull();
  });

  it("merges deltas by id, the newer card winning", () => {
    const merged = mergeSteps([step("a1", { status: "running" }), step("a2")], [step("a1", { status: "done" }), step("a3")]);
    expect(merged.map((s) => `${s.id}:${s.status}`)).toEqual(["a1:done", "a2:done", "a3:done"]);
    expect(lastLine("first\n\nsecond line  \n")).toBe("second line");
  });
});

it("ranks stages using only reported input and output, including for old jobs without stage data", () => {
  expect(stageUsage()).toEqual([]);
  const rows = stageUsage({ calls: 4, reported: 3, input: 110, output: 21, phases: {
    maths: { calls: 2, input: 70, output: 4 },
    write: { calls: 1, input: 40, output: 17, cached: 35, reasoning: 10 },
  } });
  expect(rows.map((s) => [s.label, s.total])).toEqual([["Reading maths", 74], ["Writing", 57]]);
});
