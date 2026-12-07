import "fake-indexeddb/auto";
import { it } from "vitest";
import { previewAnswers, type Rating } from "@/lib/cards";
import type { CardStateData } from "@/lib/types";
import { rng, writeGolden } from "./write";

// FSRS schedules from the production wrapper (previewAnswers → reviewed in src/lib/cards.ts, on
// ts-fsrs 6.0.0's FSRS-7 DefaultScheduler). Each case is a review history: at every step the four
// previews, then the answer actually given. Ported in ios/Packages/PadModel/Sources/PadModel/FSRS.swift.

const BASE = Date.UTC(2026, 0, 5, 1, 2, 3, 456);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/** A gap that probes every regime: same instant, seconds, learning steps, around a day, months. */
function gap(r: () => number, state: CardStateData | null): number {
  const pick = r();
  if (!state || pick < 0.1) return Math.floor(r() * 5 * MIN);
  if (pick < 0.2) return 0;
  if (pick < 0.45) return Math.max(0, state.due - (state.lastAt || state.due) + Math.floor((r() - 0.5) * 2 * HOUR));
  if (pick < 0.6) return Math.floor(r() * 20 * HOUR);
  if (pick < 0.85) return Math.floor(r() * 40 * DAY);
  return Math.floor(r() * 400 * DAY);
}

it("writes fsrs goldens", async () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const retentions = [0.9, 0.8, 0.95, 0.7, 0.97];
  for (let seq = 0; seq < 60; seq++) {
    const r = rng(1000 + seq);
    const retention = retentions[seq % retentions.length];
    let state: CardStateData | null = null;
    let now = BASE + Math.floor(r() * 30 * DAY);
    const steps: { now: number; rating: Rating }[] = [];
    const out: Record<Rating, CardStateData>[] = [];
    const length = 6 + Math.floor(r() * 14);
    for (let i = 0; i < length; i++) {
      if (state) now += gap(r, state);
      // Mostly Good, often Again, sometimes Hard or Easy: real-looking histories.
      const x = r();
      const rating: Rating = x < 0.25 ? 1 : x < 0.37 ? 2 : x < 0.9 ? 3 : 4;
      const preview = await previewAnswers(state, now, retention);
      steps.push({ now, rating });
      out.push(preview);
      state = preview[rating];
    }
    cases.push({ name: `history-${seq}`, input: { retention, steps }, output: out });
  }
  writeGolden("fsrs", { "ts-fsrs": "6.0.0", wrapper: "src/lib/cards.ts previewAnswers" }, cases);
});
