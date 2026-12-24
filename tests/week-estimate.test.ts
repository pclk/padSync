import { expect, it } from "vitest";
import { weekPrices } from "../bridge/week-estimate";
import { pipelineMeter } from "../bridge/pipeline-tokens";
import { lessonUsage } from "@/lib/pipeline-estimate";

const saved = { missing: [], checked: 34, unchecked: 0, pick: false, unknown: false };
const history = { lesson: 130_087, textbook: 131_648 };
const checks = { input: 240_459, output: 18_960, calls: 7 };
const old = { jobId: "book", tokenUsage: { ...checks, reported: 7, phases: { check: checks } } };
const last = { jobId: "book", steps: [
  "look over 12 textbook cuttings, p1 to p12", "look over 12 textbook cuttings, p13 to p24",
  "look over 10 textbook cuttings, p25 to p34", "cut p2, p4 from the textbook again",
  "cut p6 from the textbook again", "cut p7 from the textbook again", "look over 4 textbook cuttings again, p2 to p7",
].map(s => ({ title: "Week 1: " + s, phase: "check", status: "done" })) };

it("prices only outstanding work even after a large check-only run", () => {
  const previous = { runs: [old], history, last };
  const a = weekPrices(1, saved, previous);
  expect(a.rebuild.label).toBe("0 AI tokens expected");
  expect(a.rewrite.label).toBe("Est. 130,000 tokens");
  expect(a.reselect.label).toBe("Est. 262,000 tokens + image checks");
  expect(a.revise.label).toBe("Tokens vary by request");
  const next = { ...saved, checked: 0, unchecked: 35 };
  const b = weekPrices(2, next, previous);
  expect(b.rebuild.label).toBe("Est. 267,000 tokens");
  expect(b.rebuild.detail).toContain("240,459 input, 18,960 output");
  expect(b.rewrite.label).toBe("Est. 397,000 tokens");
  for (const work of [{ ...saved, unknown: true }, { ...saved, missing: ["summary"] }, { ...saved, pick: true }]) {
    expect(weekPrices(1, work, previous).rebuild.label).not.toContain("0 AI tokens");
  }
  // Never extrapolate from old combined totals with unknown steps.
  expect(weekPrices(2, next, { runs: [old] }).rebuild.label).toBe("35 excerpts need checks");
  const mixed = { ...last, steps: [...last.steps.slice(1), { ...last.steps[0], title: "check claims" }] };
  expect(weekPrices(2, next, { runs: [old], last: mixed }).rebuild.label).toBe("35 excerpts need checks");
});

it("separates picture checks and recuts from lesson usage and scopes editing history", () => {
  const meter = pipelineMeter();
  const receipt = (input_tokens: number, output_tokens: number) => JSON.stringify({ type: "result", usage: { input_tokens, output_tokens } });
  meter.begin("claude", "write")(receipt(6000, 2000));
  meter.begin("claude", "check")(receipt(700, 300));
  meter.begin("claude", "check", undefined, 2)(receipt(12000, 1000));
  meter.begin("claude", "check", undefined, 0)(receipt(5000, 2000));
  const usage = meter.result();
  expect(usage.bookChecks).toEqual({ parts: 2, input: 17000, output: 3000 });
  expect(lessonUsage(usage, 1)).toEqual({ lesson: 9000, textbook: 0 });
  expect(lessonUsage(usage, 2)).toBeUndefined();
  expect(lessonUsage({ ...usage, reported: 3 }, 1)).toBeUndefined();
  const previous = { runs: [{ jobId: "rev", tokenUsage: usage, revision: { week: 1, topic: "C1" } }] };
  const prices = weekPrices(1, saved, previous);
  expect(prices.topics[0]).toMatchObject({ id: "C1", label: "Est. 9,000 tokens" });
  expect(prices.otherTopic.label).toBe("Tokens vary by request");
  expect(prices.revise.label).toBe("Tokens vary by request");
  expect(weekPrices(2, { ...saved, unchecked: 3 }, previous).rebuild.label).toBe("Est. 30,000 tokens");
});
