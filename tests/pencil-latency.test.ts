import { describe, expect, it } from "vitest";
import { analyze, compare, parseMarksCsv, percentile, strokeLatencies, summarize } from "../scripts/pencil-latency-lib.mjs";

// FT-006: tip-to-visible-ink latency from high-speed video (scripts/pencil-latency.mjs).

const conditions = { hardware: "iPad Pro 13-inch (M4)", ipadosVersion: "26.6.2", appMode: "native", zoom: 1, displayRefreshHz: 120, cameraFps: 240 };
const marks = (frames: number[]) => frames.map((f, i) => ({ strokeIndex: i, contactFrame: 100 * i, firstInkFrame: 100 * i + f }));

describe("tip-to-ink latency", () => {
  it("turns frames into milliseconds at the camera's rate", () => {
    const [a, b] = strokeLatencies(marks([5, 8]), 240);
    expect(a).toEqual({ strokeIndex: 0, frames: 5, latencyMs: 20.83, belowCameraResolution: false });
    expect(b.latencyMs).toBe(33.33);
    expect(strokeLatencies(marks([3]), 120)[0].latencyMs).toBe(25);
  });

  it("flags one frame or less as below the camera's resolution, never as 0 ms precise", () => {
    const r = strokeLatencies(marks([0, 1, 2]), 240);
    expect(r.map((s: { belowCameraResolution: boolean }) => s.belowCameraResolution)).toEqual([true, true, false]);
    expect(r[0].latencyMs).toBe(0);
    expect(analyze({ conditions, marks: marks([0, 1, 2]), app: null }).belowCameraResolution).toBe(2);
  });

  it("refuses ink before contact", () => {
    expect(() => strokeLatencies([{ strokeIndex: 3, contactFrame: 50, firstInkFrame: 49 }], 240)).toThrow(/stroke 3/);
    expect(() => strokeLatencies(marks([1]), 0)).toThrow(/cameraFps/);
  });

  it("takes nearest-rank percentiles", () => {
    const xs = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(10);
    expect(percentile(xs, 95)).toBe(19);
    expect(percentile(xs, 100)).toBe(20);
    expect(percentile([], 50)).toBeNull();
    expect(summarize([30, 10, 20])).toEqual({ n: 3, medianMs: 20, p90Ms: 30, p95Ms: 30, maxMs: 30 });
  });

  it("joins the app's timing by stroke, and warns about too few strokes or a capped display", () => {
    const app = { maxFramesPerSecond: 60, strokes: [{ strokeIndex: 0, touchToFrameMs: 9.1 }, { strokeIndex: 1, touchToFrameMs: 8.3 }] };
    const r = analyze({ conditions: { ...conditions, lowPowerMode: true }, marks: marks([6, 7]), app });
    expect(r.strokes[0].app).toEqual({ strokeIndex: 0, touchToFrameMs: 9.1 });
    expect(r.appPipelineMedianMs).toBe(8.3);
    expect(r.warnings.join(" ")).toMatch(/only 2 strokes/);
    expect(r.warnings.join(" ")).toMatch(/Low Power Mode/);
    expect(r.warnings.join(" ")).toMatch(/60 Hz/);
    expect(analyze({ conditions, marks: marks(Array(24).fill(6)), app: null }).warnings).toEqual([]);
  });

  it("compares runs only under the same conditions", () => {
    const base = analyze({ conditions, marks: marks(Array(20).fill(6)), app: null });
    const slower = analyze({ conditions, marks: marks(Array(20).fill(9)), app: null });
    expect(compare(base, slower)).toMatchObject({ comparable: true, medianDeltaMs: 12.5, withinResolution: false });
    const same = analyze({ conditions, marks: marks([...Array(19).fill(6), 7]), app: null });
    expect(compare(base, same)).toMatchObject({ comparable: true, medianDeltaMs: 0, withinResolution: true });
    const web = analyze({ conditions: { ...conditions, appMode: "web", zoom: 0.75 }, marks: marks(Array(20).fill(6)), app: null });
    expect(compare(base, web)).toEqual({ comparable: false, mismatched: ['appMode: "native" vs "web"', "zoom: 1 vs 0.75"] });
  });

  it("reads marks from CSV in any column order", () => {
    expect(parseMarksCsv("# run 1\nfirstInkFrame,strokeIndex,contactFrame\n106,0,100\n\n212,1,205\n")).toEqual([
      { strokeIndex: 0, contactFrame: 100, firstInkFrame: 106 },
      { strokeIndex: 1, contactFrame: 205, firstInkFrame: 212 },
    ]);
    expect(() => parseMarksCsv("strokeIndex,contactFrame\n0,1")).toThrow(/firstInkFrame/);
  });
});
