import { recordLag } from "./lags";
import { clockKnown, onRoomFrame, sendRoomFrame, serverNow, type RoomFrame } from "./sync-socket";
import { STROKE_STRIDE, type StrokeData } from "./types";
import { playbackDelay } from "./follow-smooth";

// Live ink: a stroke still being drawn goes over the sync socket every few tens of milliseconds, so
// other devices draw it before it is saved. The room passes these frames on and never stores them
// (worker/src/index.ts). The saved stroke keeps the frame's id (or names it in `strokeId`, from the
// iPad), so a receiver's copy goes when the real stroke paints (InkController.ackPainted).
// How often is the performance preset's liveInkMs (src/lib/sync-policy.ts); zero sends nothing.

export interface InkFrame extends RoomFrame {
  t: "ink";
  /** The stroke's id while drawn. */
  id: string;
  notebookId: string;
  sectionId: string;
  /** Index in `pts` of this frame's first number: what the receiver must already hold. */
  from: number;
  pts: number[];
  /** Everything but the points, on the first frame. */
  style?: Omit<StrokeData, "pts">;
  /** The stroke is finished: "kept" (saved, under `strokeId` when that differs from `id`) or "dropped". */
  end?: "kept" | "dropped";
  strokeId?: string;
  /** When this frame's first point was drawn, on the room's clock: how the receiver times the lag. */
  at?: number;
}

let intervalMs = 0;
export function setLiveInkInterval(ms: number) {
  intervalMs = Math.max(0, ms);
}

/** Sends one stroke as it grows: call update() with each new sample, then end(). */
export class LiveInkSender {
  private sent = 0;
  private last = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the oldest point not yet sent was drawn (room clock). */
  private waitingSince = 0;

  constructor(private id: string, private notebookId: string, private sectionId: string, private data: StrokeData) {}

  update() {
    if (!intervalMs) return;
    if (!this.waitingSince && clockKnown()) this.waitingSince = serverNow();
    if (this.timer) return;
    const wait = this.last + intervalMs - performance.now();
    if (wait <= 0) this.flush();
    else this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
  }

  end(kept: boolean) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Nothing was shown anywhere: nothing to finish.
    if (!this.sent) return;
    this.flush(kept ? "kept" : "dropped");
  }

  private flush(end?: InkFrame["end"]) {
    const { pts, ...style } = this.data;
    const fresh = pts.slice(this.sent);
    if (!fresh.length && !end) return;
    const frame: InkFrame = { t: "ink", id: this.id, notebookId: this.notebookId, sectionId: this.sectionId, from: this.sent, pts: fresh, ...(this.sent ? {} : { style }), ...(end ? { end } : {}), ...(this.waitingSince && fresh.length ? { at: Math.round(this.waitingSince) } : {}) };
    // Not sent (socket closed): the next frame starts from the same place.
    if (!sendRoomFrame(frame)) return;
    this.waitingSince = 0;
    this.sent = pts.length;
    this.last = performance.now();
  }
}

/** What draws other devices' strokes in progress (the open notebook's InkController). */
export interface LiveInkView {
  notebookId: string;
  showRemote(id: string, sectionId: string, data: StrokeData): void;
  /** `next` is the saved stroke's id when it differs: the copy stays until that one paints. */
  hideRemote(id: string, next?: string): void;
}

/** A stroke nobody has added to for this long was abandoned (its device closed or lost the socket). */
const STALE_MS = 5000;

export interface LiveInkPlayback {
  /** Off: each frame is drawn as it lands (tests, or anyone who wants it raw). */
  smooth?: boolean;
  now?(): number;
  frame?(cb: () => void): number;
}

interface Playing {
  sectionId: string;
  style: Omit<StrokeData, "pts">;
  pts: number[];
  /** Points drawn so far. */
  shown: number;
  /** Local time at which the stroke's own t = 0 is drawn: playback runs a little behind the frames. */
  start: number;
  /** The last frame's end, waiting until every point is drawn. */
  end?: { how: "kept" | "dropped"; strokeId?: string };
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Draws other devices' live ink in `view`; returns the call that stops. The points are drawn at the
 * pace they were written (each carries its time in the stroke, STROKE_STRIDE's t), a little behind
 * the frames (follow-smooth.ts), so a stroke grows evenly instead of a frame's worth at a time.
 */
export function watchLiveInk(view: LiveInkView, playback: LiveInkPlayback = {}) {
  const smooth = playback.smooth ?? true;
  const now = playback.now ?? (() => performance.now());
  const frame = playback.frame ?? ((cb: () => void) => requestAnimationFrame(cb));
  const strokes = new Map<string, Playing>();
  let raf = 0;
  const tOf = (s: Playing, i: number) => s.pts[i * STROKE_STRIDE + STROKE_STRIDE - 1];
  const count = (s: Playing) => s.pts.length / STROKE_STRIDE;
  const drop = (id: string) => {
    const s = strokes.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    strokes.delete(id);
    view.hideRemote(id);
  };
  const finish = (id: string, s: Playing) => {
    clearTimeout(s.timer);
    strokes.delete(id);
    if (s.end!.how === "dropped") return view.hideRemote(id);
    view.showRemote(id, s.sectionId, { ...s.style, pts: s.pts });
    view.hideRemote(id, s.end!.strokeId ?? id);
  };
  // Draws every playing stroke up to where playback has reached; runs while any is playing.
  const tick = () => {
    raf = 0;
    const delay = playbackDelay(intervalMs || 66);
    for (const [id, s] of strokes) {
      const n = count(s);
      if (!n) continue;
      let at = now() - s.start;
      // Fallen well behind what has arrived (a slow tab, a burst after a stall): catch up.
      if (tOf(s, n - 1) - at > delay + 250) {
        s.start = now() - (tOf(s, n - 1) - delay);
        at = now() - s.start;
      }
      let k = s.shown;
      while (k < n && tOf(s, k) <= at) k++;
      // A stroke whose end has arrived is drawn out to the end, then handed over.
      if (s.end && k >= n) {
        finish(id, s);
        continue;
      }
      if (k > s.shown) {
        s.shown = k;
        view.showRemote(id, s.sectionId, { ...s.style, pts: s.pts.slice(0, k * STROKE_STRIDE) });
      }
    }
    if (strokes.size) raf = frame(tick);
  };
  const play = () => {
    if (!raf) raf = frame(tick);
  };
  const off = onRoomFrame((raw) => {
    if (raw.t !== "ink") return;
    const f = raw as InkFrame;
    if (f.notebookId !== view.notebookId || typeof f.id !== "string" || !Array.isArray(f.pts)) return;
    if (typeof f.at === "number" && clockKnown()) recordLag("ink", serverNow() - f.at);
    let s = strokes.get(f.id);
    if (!s) {
      // Joined after the stroke began: wait for the saved one.
      if (f.from !== 0 || !f.style) return;
      const t0 = f.pts.length >= STROKE_STRIDE ? f.pts[STROKE_STRIDE - 1] : 0;
      s = { sectionId: f.sectionId, style: f.style, pts: [], shown: 0, start: now() + playbackDelay(intervalMs || 66) - t0 };
      strokes.set(f.id, s);
    }
    if (s.timer) clearTimeout(s.timer);
    // A frame went missing: the copy would be wrong, so stop drawing it.
    if (f.from !== s.pts.length || f.pts.length % STROKE_STRIDE) return drop(f.id);
    for (let i = 0; i < f.pts.length; i++) s.pts.push(f.pts[i]);
    if (f.end) s.end = { how: f.end, strokeId: f.strokeId };
    if (!smooth) {
      if (s.end) return finish(f.id, s);
      s.shown = count(s);
      view.showRemote(f.id, s.sectionId, { ...s.style, pts: s.pts.slice() });
    } else {
      if (s.end?.how === "dropped") return finish(f.id, s);
      play();
    }
    if (!s.end) s.timer = setTimeout(() => drop(f.id), STALE_MS);
  });
  return () => {
    off();
    for (const id of [...strokes.keys()]) drop(id);
  };
}
