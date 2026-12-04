import { describe, expect, it } from "vitest";
import { comparability, compareWorkload } from "../scripts/profile-lib.mjs";

// FT-007: comparing workload profiles (scripts/profile-ipad.mjs compare).

const report = (over: Record<string, unknown> = {}, device: Record<string, unknown> = {}) => ({
  workload: "long-notebook",
  device: { model: "iPad16,5", osVersion: "26.6.2", kind: "device", chargingState: "unplugged", initialThermalState: "nominal", ...device },
  completeness: { expected: 10, actual: 10, ok: true },
  frames: { p50Ms: 8.3, p95Ms: 9.1, p99Ms: 16.6, hitches: 4 },
  memory: { peakMiB: 300 },
  durationS: 14,
  ...over,
});

describe("workload profile comparison", () => {
  it("passes an equal run and fails a slower or heavier one", () => {
    expect(compareWorkload(report(), report()).every((r) => r.ok)).toBe(true);
    const slow = compareWorkload(report(), report({ frames: { p50Ms: 8.3, p95Ms: 16.7, p99Ms: 33, hitches: 40 }, memory: { peakMiB: 420 } }));
    expect(slow.filter((r) => !r.ok).map((r) => r.metric)).toEqual(["frames.p95Ms", "frames.p99Ms", "frames.hitches", "memory.peakMiB"]);
    expect(slow.find((r) => r.metric === "memory.peakMiB")?.change).toBe(120);
  });

  it("fails a fast run that didn't finish its work", () => {
    const quick = compareWorkload(report(), report({ completeness: { expected: 10, actual: 7, ok: false }, durationS: 3 }));
    expect(quick.find((r) => r.metric === "completeness")?.ok).toBe(false);
    expect(quick.find((r) => r.metric === "durationS")?.ok).toBe(true);
  });

  it("refuses other hardware or OS, and keeps thermal and battery apart across charging states", () => {
    expect(comparability(report(), report({}, { model: "iPad17,4" }))).toMatchObject({ comparable: false, problems: ["model: iPad16,5 vs iPad17,4"] });
    const plugged = comparability(report(), report({}, { chargingState: "charging" }));
    expect(plugged).toMatchObject({ comparable: true, thermalComparable: false });
    expect(comparability(report(), report({}, { initialThermalState: "serious" })).thermalProblems).toEqual(["candidate started serious"]);
  });
});
