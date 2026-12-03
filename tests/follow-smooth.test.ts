import { describe, expect, it } from "vitest";
import { FollowSmoother, playbackDelay, sampleAt } from "@/lib/follow-smooth";

// Smooth live following (src/lib/follow-smooth.ts): the iPad's live scroll frames played back a
// little behind, interpolated at the screen's own rate, instead of a jump per frame.

describe("playback", () => {
  it("runs two frame intervals behind, within bounds", () => {
    expect(playbackDelay(33)).toBe(66);
    expect(playbackDelay(10)).toBe(60);
    expect(playbackDelay(1000)).toBe(300);
  });

  it("interpolates between the frames either side, and holds the ends", () => {
    const s = [{ at: 0, y: 0 }, { at: 100, y: 200 }];
    expect(sampleAt(s, 50, (x) => x.y)).toBe(100);
    expect(sampleAt(s, -10, (x) => x.y)).toBe(0);
    expect(sampleAt(s, 500, (x) => x.y)).toBe(200);
  });

  it("scrolls smoothly between frames, stops at the newest, and stays still while paused", () => {
    let t = 0;
    let paused = false;
    const ys: number[] = [];
    const frames: (() => void)[] = [];
    const smoother = new FollowSmoother({
      now: () => t,
      intervalMs: () => 33,
      toY: (s) => s.offsetY,
      scrollTo: (y) => ys.push(y),
      paused: () => paused,
      frame: (cb) => (frames.push(cb), frames.length),
      cancelFrame: () => {},
    });
    const run = (to: number) => {
      t = to;
      frames.splice(0).forEach((cb) => cb());
    };
    smoother.push({ sectionId: "a", offsetY: 0, at: 0 });
    smoother.push({ sectionId: "a", offsetY: 330, at: 33 });
    run(66);
    expect(ys.at(-1)).toBe(0);
    run(66 + 16.5);
    expect(ys.at(-1)).toBeCloseTo(165);
    paused = true;
    run(66 + 20);
    expect(ys.at(-1)).toBeCloseTo(165);
    paused = false;
    run(66 + 40);
    expect(ys.at(-1)).toBe(330);
    // Reached the newest frame: no more screen frames asked for.
    expect(frames).toHaveLength(0);
  });
});
