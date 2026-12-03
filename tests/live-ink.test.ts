import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StrokeData } from "@/lib/types";

// Live ink (src/lib/live-ink.ts): a stroke in progress, sent over the sync socket and drawn elsewhere.

const sent: Record<string, unknown>[] = [];
let listener: ((f: Record<string, unknown>) => void) | null = null;
let open = true;
vi.mock("@/lib/sync-socket", () => ({
  clockKnown: () => false,
  serverNow: () => Date.now(),
  sendRoomFrame: (f: Record<string, unknown>) => (open ? (sent.push(f), true) : false),
  onRoomFrame: (l: (f: Record<string, unknown>) => void) => ((listener = l), () => (listener = null)),
}));
const ink = await import("@/lib/live-ink");

const pt = (x: number) => [x, x, 0.5, 1.57, 0, x];
const stroke = (): StrokeData => ({ tool: "pen", color: "#000", size: 2, pts: [], t0: 1, input: "pen", device: "ipad" });

beforeEach(() => {
  sent.length = 0;
  open = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
  ink.setLiveInkInterval(0);
});

describe("sending", () => {
  it("sends nothing while live ink is off", () => {
    const data = stroke();
    const s = new ink.LiveInkSender("a", "nb", "s1", data);
    data.pts.push(...pt(1));
    s.update();
    s.end(true);
    expect(sent).toEqual([]);
  });

  it("sends at most one frame per interval, the style first, then only the new points, and the end", () => {
    ink.setLiveInkInterval(100);
    const data = stroke();
    const s = new ink.LiveInkSender("a", "nb", "s1", data);
    data.pts.push(...pt(1));
    s.update();
    data.pts.push(...pt(2));
    s.update();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ t: "ink", id: "a", notebookId: "nb", sectionId: "s1", from: 0, pts: pt(1), style: { tool: "pen", color: "#000", size: 2 } });
    vi.advanceTimersByTime(100);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ from: 6, pts: pt(2) });
    expect(sent[1].style).toBeUndefined();
    s.end(true);
    expect(sent[2]).toMatchObject({ from: 12, pts: [], end: "kept" });
  });

  it("resends from the same place after the socket was closed, and says a stray dot was dropped", () => {
    ink.setLiveInkInterval(50);
    const data = stroke();
    const s = new ink.LiveInkSender("a", "nb", "s1", data);
    open = false;
    data.pts.push(...pt(1));
    s.update();
    expect(sent).toEqual([]);
    open = true;
    vi.advanceTimersByTime(60);
    data.pts.push(...pt(2));
    s.update();
    expect(sent[0]).toMatchObject({ from: 0, pts: [...pt(1), ...pt(2)] });
    s.end(false);
    expect(sent[1]).toMatchObject({ end: "dropped" });
  });
});

describe("receiving", () => {
  const view = () => ({ notebookId: "nb", showRemote: vi.fn(), hideRemote: vi.fn() });
  const frame = (o: Record<string, unknown>) => listener!({ t: "ink", id: "a", notebookId: "nb", sectionId: "s1", from: 0, pts: pt(1), style: { tool: "pen", color: "#000", size: 2, t0: 1, input: "pen", device: "ipad" }, ...o });

  it("draws the stroke as it grows and hands it to the saved stroke's id when it ends", () => {
    const v = view();
    const stop = ink.watchLiveInk(v, { smooth: false });
    frame({});
    frame({ from: 6, pts: pt(2), style: undefined });
    expect(v.showRemote).toHaveBeenLastCalledWith("a", "s1", expect.objectContaining({ pts: [...pt(1), ...pt(2)] }));
    frame({ from: 12, pts: [], style: undefined, end: "kept", strokeId: "saved" });
    expect(v.hideRemote).toHaveBeenCalledWith("a", "saved");
    stop();
  });

  it("stops drawing after a gap, a drop, or silence, and ignores other notebooks and strokes joined midway", () => {
    const v = view();
    const stop = ink.watchLiveInk(v, { smooth: false });
    frame({ notebookId: "other" });
    frame({ id: "b", from: 6, style: undefined });
    expect(v.showRemote).not.toHaveBeenCalled();
    frame({});
    frame({ from: 30, pts: pt(3), style: undefined });
    expect(v.hideRemote).toHaveBeenCalledWith("a");
    frame({ id: "c" });
    frame({ id: "c", from: 6, pts: [], style: undefined, end: "dropped" });
    expect(v.hideRemote).toHaveBeenCalledWith("c");
    frame({ id: "d" });
    vi.advanceTimersByTime(5001);
    expect(v.hideRemote).toHaveBeenCalledWith("d");
    stop();
  });

  it("plays a stroke back at the pace it was written, a little behind the frames, then hands it over", () => {
    ink.setLiveInkInterval(33);
    const v = view();
    let t = 0;
    const frames: (() => void)[] = [];
    const stop = ink.watchLiveInk(v, { now: () => t, frame: (cb) => (frames.push(cb), frames.length) });
    const run = (to: number) => {
      t = to;
      const due = frames.splice(0);
      due.forEach((cb) => cb());
    };
    // Points written at 0, 10, 20 and 30 ms of the stroke; playback runs 66 ms behind (two intervals).
    frame({ pts: [...pt(0), ...pt(10)] });
    frame({ from: 12, pts: [...pt(20), ...pt(30)], style: undefined });
    run(50);
    expect(v.showRemote).not.toHaveBeenCalled();
    run(66 + 10);
    expect(v.showRemote).toHaveBeenLastCalledWith("a", "s1", expect.objectContaining({ pts: [...pt(0), ...pt(10)] }));
    run(66 + 25);
    expect(v.showRemote).toHaveBeenLastCalledWith("a", "s1", expect.objectContaining({ pts: [...pt(0), ...pt(10), ...pt(20)] }));
    // The end waits for the last point to be drawn before the saved stroke takes over.
    frame({ from: 24, pts: [], style: undefined, end: "kept", strokeId: "saved" });
    run(66 + 26);
    expect(v.hideRemote).not.toHaveBeenCalled();
    run(66 + 31);
    expect(v.showRemote).toHaveBeenLastCalledWith("a", "s1", expect.objectContaining({ pts: [...pt(0), ...pt(10), ...pt(20), ...pt(30)] }));
    expect(v.hideRemote).toHaveBeenCalledWith("a", "saved");
    stop();
  });

  it("catches up when it falls well behind what has arrived", () => {
    ink.setLiveInkInterval(33);
    const v = view();
    let t = 0;
    const frames: (() => void)[] = [];
    const stop = ink.watchLiveInk(v, { now: () => t, frame: (cb) => (frames.push(cb), frames.length) });
    frame({ pts: [...pt(0), ...pt(1000)] });
    t = 10;
    frames.splice(0).forEach((cb) => cb());
    // A second of stroke already here: playback jumps to just behind its newest point.
    expect(v.showRemote).toHaveBeenLastCalledWith("a", "s1", expect.objectContaining({ pts: pt(0) }));
    t = 10 + 66;
    frames.splice(0).forEach((cb) => cb());
    expect(v.showRemote).toHaveBeenLastCalledWith("a", "s1", expect.objectContaining({ pts: [...pt(0), ...pt(1000)] }));
    stop();
  });
});
