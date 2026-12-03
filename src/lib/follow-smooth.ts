// Smooth live following. Live frames (live-view.ts, live-ink.ts) arrive every 33–250 ms, unevenly
// (network jitter, the sender's own frame timing), so drawing each the moment it lands shows as steps.
// A follower instead plays them back a little behind: a short buffer (about two frame intervals), with
// the screen drawn at its own refresh rate between the two frames either side of the playback time.
// That trades ~70 ms at 30 fps for motion without steps.

/** How far behind the newest frame playback runs: two intervals, so one late frame doesn't stall it. */
export function playbackDelay(intervalMs: number) {
  return Math.min(300, Math.max(60, intervalMs * 2));
}

/** Linear interpolation of `samples` (sorted by `at`) at time `t`; the first or last outside them. */
export function sampleAt<S extends { at: number }>(samples: readonly S[], t: number, value: (s: S) => number | null): number | null {
  if (!samples.length) return null;
  if (t <= samples[0].at) return value(samples[0]);
  const last = samples[samples.length - 1];
  if (t >= last.at) return value(last);
  let i = 1;
  while (samples[i].at < t) i++;
  const a = samples[i - 1], b = samples[i];
  const va = value(a), vb = value(b);
  if (va === null || vb === null) return vb ?? va;
  return va + (vb - va) * ((t - a.at) / (b.at - a.at || 1));
}

export interface FollowSample {
  sectionId: string;
  offsetY: number;
  /** When the iPad was here: the room's clock when known, else when the frame arrived. */
  at: number;
}

export interface FollowSmootherOptions {
  /** The clock samples are on. */
  now(): number;
  /** The live follow interval (followMs), for the playback delay. */
  intervalMs(): number;
  /** The window scroll that puts a section's offset where the iPad has it; null if it isn't laid out. */
  toY(sample: FollowSample): number | null;
  scrollTo(y: number): void;
  /** True while this device shouldn't move (used recently, drawing, Follow off). */
  paused(): boolean;
  frame?(cb: () => void): number;
  cancelFrame?(id: number): void;
}

/** Plays the iPad's live scroll back smoothly on a following device. */
export class FollowSmoother {
  private samples: FollowSample[] = [];
  private raf = 0;
  private readonly frame: (cb: () => void) => number;
  private readonly cancelFrame: (id: number) => void;

  constructor(private o: FollowSmootherOptions) {
    this.frame = o.frame ?? ((cb) => requestAnimationFrame(cb));
    this.cancelFrame = o.cancelFrame ?? ((id) => cancelAnimationFrame(id));
  }

  push(s: FollowSample) {
    // Out of order or a clock step: start again from this one rather than play backwards.
    if (this.samples.length && s.at <= this.samples[this.samples.length - 1].at) this.samples = [];
    this.samples.push(s);
    if (this.samples.length > 64) this.samples.splice(0, this.samples.length - 64);
    if (!this.raf) this.raf = this.frame(this.tick);
  }

  stop() {
    if (this.raf) this.cancelFrame(this.raf);
    this.raf = 0;
    this.samples = [];
  }

  /** One screen frame; exposed for tests. */
  tick = () => {
    this.raf = 0;
    if (!this.samples.length) return;
    const last = this.samples[this.samples.length - 1];
    let t = this.o.now() - playbackDelay(this.o.intervalMs());
    // Far behind (a clock that drifted, a tab that slept): jump to just behind the newest frame.
    if (last.at - t > 1000) t = last.at - playbackDelay(this.o.intervalMs());
    // Samples older than the one before t are done with.
    while (this.samples.length > 2 && this.samples[1].at <= t) this.samples.shift();
    const y = sampleAt(this.samples, t, this.o.toY);
    if (y !== null && !this.o.paused()) this.o.scrollTo(y);
    // Keep drawing until playback reaches the newest frame.
    if (t < last.at) this.raf = this.frame(this.tick);
    else this.samples = [last];
  };
}
