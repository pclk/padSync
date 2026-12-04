import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StrokeEntity } from "@/lib/types";

// PS-096: a cold dense tile computes its outlines a few ms per frame, then paints in one go.

class FakePath { constructor(public d?: string) {} moveTo() {} lineTo() {} quadraticCurveTo() {} bezierCurveTo() {} closePath() {} arc() {} }
vi.stubGlobal("Path2D", FakePath);
vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));

let n = 0;
const stroke = (tool: "pen" | "highlighter" = "pen", t0 = n): StrokeEntity => {
  const id = `s${n++}`;
  const pts: number[] = [];
  for (let i = 0; i < 120; i++) pts.push(10 + i * 3, 20 + Math.sin(i / 5) * 9, 0.5, 1.2, 0, i * 8);
  return { id, kind: "stroke", notebookId: "nb", parentId: "sec", data: { tool, color: tool === "pen" ? "#000" : "#ff0", size: 3, t0, pts, input: "pen" }, hlc: `h${id}`, deleted: 0, dirty: 0 } as unknown as StrokeEntity;
};

beforeEach(() => vi.resetModules());

describe("warming outlines", () => {
  it("stops at the budget, and every stroke is cached once done", async () => {
    const { warmStrokePaths, hasCachedPath } = await import("@/ink/render");
    const strokes = Array.from({ length: 2000 }, () => stroke());
    // A clock that moves 0.1 ms per reading: the budget is tested, not this machine's speed (a GC
    // pause under a loaded test run made the wall clock overrun).
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 0.1));
    try {
      let at = 0, steps = 0;
      while (at < strokes.length) {
        const t = performance.now();
        const from = at;
        at = warmStrokePaths(strokes, at, t + 2);
        steps++;
        // It checks the clock before each stroke: none starts past the deadline.
        expect(at - from).toBeLessThanOrEqual(20);
        expect(clock - t).toBeLessThan(2 + 0.1 + 1e-9);
      }
      expect(steps).toBeGreaterThan(1);
    } finally {
      now.mockRestore();
    }
    expect(strokes.every(hasCachedPath)).toBe(true);
  });

  it("evicts the least recently used, never what was just warmed", async () => {
    const { cachedPath, hasCachedPath, pathCacheSize, PATH_CACHE_MAX, seedPath } = await import("@/ink/render");
    const old = Array.from({ length: PATH_CACHE_MAX }, (_, i) => ({ id: `o${i}`, hlc: "h" }));
    for (const s of old) seedPath(s, new FakePath() as unknown as Path2D);
    const fresh = Array.from({ length: 50 }, () => stroke());
    for (const s of fresh) cachedPath(s);
    expect(pathCacheSize()).toBeLessThanOrEqual(PATH_CACHE_MAX);
    expect(fresh.every(hasCachedPath)).toBe(true);
    expect(hasCachedPath(old[0])).toBe(false);
  });

  it("paints the same, in the same order, warmed or cold", async () => {
    const { paintStrokes, warmStrokePaths } = await import("@/ink/render");
    const strokes = [stroke("pen", 5), stroke("highlighter", 3), stroke("pen", 1), stroke("highlighter", 9)];
    const log = (calls: string[]) => ({ fill: () => calls.push("fill"), set fillStyle(v: string) { calls.push(v); }, set globalAlpha(v: number) { calls.push(`a${v}`); }, set globalCompositeOperation(v: string) { calls.push(v); }, save() {}, restore() {}, translate() {} }) as unknown as CanvasRenderingContext2D;
    const cold: string[] = [];
    paintStrokes(log(cold), strokes);
    vi.resetModules();
    const again = await import("@/ink/render");
    again.warmStrokePaths(strokes, 0, performance.now() + 1000);
    const warm: string[] = [];
    again.paintStrokes(log(warm), strokes);
    expect(warm).toEqual(cold);
    expect(warmStrokePaths).toBeTypeOf("function");
  });
});

describe("the tile queue", () => {
  it("paints a tile once its outlines are ready, on-screen tiles first, and not after a cancel", async () => {
    const { warmThenPaint, run } = await import("@/ink/tile-warm");
    const { hasCachedPath } = await import("@/ink/render");
    const order: string[] = [];
    const offStrokes = Array.from({ length: 300 }, () => stroke());
    const onStrokes = Array.from({ length: 300 }, () => stroke());
    const gone = Array.from({ length: 300 }, () => stroke());
    warmThenPaint(offStrokes, () => order.push("off"), () => false);
    warmThenPaint(onStrokes, () => { order.push("on"); expect(onStrokes.every(hasCachedPath)).toBe(true); }, () => true);
    const cancel = warmThenPaint(gone, () => order.push("cancelled"), () => true);
    cancel();
    for (let i = 0; i < 400 && order.length < 2; i++) run(2);
    expect(order).toEqual(["on", "off"]);
  });
});
