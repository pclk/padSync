import type { PencilRecording } from "@/ink/recording";
import type { StrokeData } from "@/lib/types";
import { letterPaths, synthesize } from "./synthetic-pencil";

// The SYNTHETIC recordings checked in under tests/fixtures/pencil/. Each is generated from the spec
// here (tests/pencil-fixtures.test.ts keeps the files in step); none came from a device. Real
// iPad recordings go next to them as files only — see docs/developer/12-testing-and-operations.md.

/** A straight stroke already on the page, for the eraser fixtures. */
const SEED: { sectionId: string; id: string; data: StrokeData } = {
  sectionId: "synthetic-section",
  id: "seed-line",
  data: { tool: "pen", color: "#1e293b", size: 3, pts: Array.from({ length: 31 }, (_, i) => [100 + i * 10, 200, 0.5, 1.2, 2, i * 8]).flat(), t0: 0, input: "pen", device: "seed" },
};

const word = (text: string, x: number, y: number, ms = 200) => letterPaths(text, x, y).map((path) => ({ path, durationMs: path.length === 1 ? 70 : ms }));

export const FIXTURES: Record<string, () => PencilRecording> = {
  // Plain handwriting-like strokes at zoom 1: multiple strokes, a dot (the i), coalesced and
  // predicted samples on every move.
  "synthetic-words": () => synthesize({ label: "words: hi lo", strokes: [...word("hi", 120, 100), ...word("lo", 200, 100, 260)] }),
  // The same kind of writing on a zoomed-out, scrolled page across two sections: section
  // coordinates must come out as if written at zoom 1.
  "synthetic-zoomed-two-sections": () =>
    synthesize({
      label: "zoomed 0.75, two sections",
      zoom: 0.75,
      rect: { left: 212.5, top: -340.25 },
      strokes: [...word("at", 300, 200).map((s) => ({ ...s, section: "sec-a" })), ...word("hit", 80, 60).map((s) => ({ ...s, section: "sec-b" }))],
    }),
  // What goes wrong on real iPads: a cancelled stroke (Scribble/system gesture), lost capture with a
  // late pointerup, a finger on the page (palm), a light bounce the stray-dot filter removes, slow
  // writing with tilt changes, a mouse stroke, and a stroke still open when recording stopped.
  "synthetic-edge-cases": () =>
    synthesize({
      label: "edge cases",
      strokes: [
        { path: [[100, 300], [180, 320]], durationMs: 150, end: "cancel" },
        { path: [[100, 360], [140, 400], [180, 360]], durationMs: 200, end: "lost" },
        { path: [[400, 300], [460, 340]], durationMs: 120, pointerType: "touch", pointerId: 11, gapMs: 0 },
        { path: [[250, 250]], durationMs: 12, pressure: () => 0.04 },
        { path: [[100, 450], [300, 452]], durationMs: 900, altitude: (u) => 0.5 + 0.9 * u, azimuth: (u) => 1 + 3 * u, pressure: (u) => 0.1 + 0.6 * u },
        { path: [[100, 520], [160, 560]], durationMs: 150, pointerType: "mouse", pointerId: 1, gapMs: 0 },
        { path: [[100, 600], [200, 640]], durationMs: 160, end: "open" },
      ],
    }),

  // FT-005: one fixture per web gesture, each with its expected outcome (checked by
  // tests/pencil-outcomes.test.ts). Real iPad + Pencil captures of the same gestures go beside these
  // as files, marked source "device" with their captureDevice and signedOff.
  "gesture-writing": () => synthesize({ label: "gesture: writing", strokes: word("ab", 140, 120), fixture: { gestureKind: "writing", expectedOutcome: { committed: word("ab", 140, 120).length, discarded: 0 } } }),
  "gesture-pressure": () =>
    synthesize({
      label: "gesture: pressure ramp light to hard",
      strokes: [{ path: [[100, 200], [500, 210]], durationMs: 1200, pressure: (u) => 0.05 + 0.9 * u }],
      fixture: { gestureKind: "pressure", expectedOutcome: { committed: 1, discarded: 0 } },
    }),
  "gesture-tilt": () =>
    synthesize({
      label: "gesture: tilt from upright to flat",
      strokes: [{ path: [[100, 260], [400, 300]], durationMs: 900, altitude: (u) => 1.45 - 1.1 * u, azimuth: (u) => 0.4 + 2.4 * u }],
      fixture: { gestureKind: "tilt", expectedOutcome: { committed: 1, discarded: 0 } },
    }),
  // A hand resting on the page (touch) while the Pencil writes: only the Pencil inks.
  "gesture-palm-rest": () =>
    synthesize({
      label: "gesture: palm resting while writing",
      strokes: [
        { path: [[700, 500], [705, 520], [702, 540]], durationMs: 600, pointerType: "touch", pointerId: 21, gapMs: 0 },
        { path: [[120, 420], [320, 430]], durationMs: 300 },
        { path: [[720, 520], [730, 530]], durationMs: 400, pointerType: "touch", pointerId: 22, gapMs: 0 },
      ],
      fixture: { gestureKind: "palm-rest", expectedOutcome: { committed: 1, discarded: 0 } },
    }),
  // The eraser passing just outside a stroke (PS-002): eraser radius 10 + half the stroke's width 1.5,
  // then 3 units clear. Nothing is erased.
  "gesture-eraser-near-miss": () =>
    synthesize({
      label: "gesture: eraser passes 3 units clear of a stroke",
      strokes: [{ path: [[90, 214.5], [410, 214.5]], durationMs: 500, tool: { kind: "eraser" } }],
      fixture: { gestureKind: "eraser-near-miss", seed: [SEED], expectedOutcome: { committed: 0, erased: [], surviving: [SEED.id] } },
    }),
  // The same pass 5 units from it: erased.
  "gesture-eraser-hit": () =>
    synthesize({
      label: "gesture: eraser crosses a stroke",
      strokes: [{ path: [[90, 205], [410, 205]], durationMs: 500, tool: { kind: "eraser" } }],
      fixture: { gestureKind: "eraser-hit", seed: [SEED], expectedOutcome: { committed: 0, erased: [SEED.id], surviving: [] } },
    }),
  // A system gesture cancels the stroke midway (pointercancel): the web keeps what was written so far.
  "gesture-cancelled": () =>
    synthesize({
      label: "gesture: stroke cancelled by the system",
      strokes: [{ path: [[100, 300], [260, 320]], durationMs: 250, end: "cancel" }],
      fixture: { gestureKind: "cancelled", expectedOutcome: { committed: 1, discarded: 0 } },
    }),
};
