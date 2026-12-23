import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRecording, type PencilRecording } from "@/ink/recording";
import { checkOutcome, runReplay } from "@/ink/replay-harness";

// FT-005: every Pencil fixture with metadata replays to its expected outcome — strokes committed
// and discarded, and which seeded strokes the eraser took or left. Web pointer input only: native
// PencilKit outcomes are checked by ios/PadSyncTests/PencilOutcomeReplayTests.swift.

const dir = join(import.meta.dirname, "fixtures", "pencil");
const loadCache = new Map<string, PencilRecording>();
const load = (f: string): PencilRecording => {
  const hit = loadCache.get(f);
  if (hit) return hit;
  const parsed = parseRecording(readFileSync(join(dir, f), "utf8"));
  if (!parsed.ok) throw new Error(`${f}: ${parsed.errors.join("\n")}`);
  loadCache.set(f, parsed.recording);
  return parsed.recording;
};
const files = readdirSync(dir).filter((f) => f.endsWith(".pencil.json"));
const withMeta = files.filter((f) => load(f).fixture);

describe("Pencil fixture outcomes", () => {
  it("covers every web gesture kind", () => {
    const kinds = new Set(withMeta.map((f) => load(f).fixture!.gestureKind));
    // Squeeze is a Pencil Pro gesture Safari doesn't expose to pages: native fixtures only.
    for (const k of ["writing", "pressure", "tilt", "palm-rest", "eraser-near-miss", "eraser-hit", "cancelled"]) expect(kinds, k).toContain(k);
  });

  for (const f of withMeta) {
    it(`${f} replays to its expected outcome`, () => {
      const rec = load(f);
      expect(rec.fixture!.inputPath).toBe("web-pointer");
      // A device capture says what it was captured on and who confirmed the outcome; a synthetic one says so.
      if (rec.source === "device") {
        expect(rec.fixture!.captureDevice).not.toMatch(/synthetic/i);
        expect(rec.fixture!.expectedOutcome.signedOff, "device fixtures are signed off").toBeTruthy();
      } else expect(rec.fixture!.captureDevice).toMatch(/synthetic/i);
      expect(checkOutcome(rec, runReplay(rec))).toEqual([]);
    });
  }

  it("fails loudly, naming the fixture and field, when an outcome changes", () => {
    const rec = load("gesture-eraser-near-miss.pencil.json");
    const report = runReplay(rec);
    const perturbed = { ...rec, fixture: { ...rec.fixture!, expectedOutcome: { ...rec.fixture!.expectedOutcome, surviving: [], erased: ["seed-line"] } } };
    expect(checkOutcome(perturbed, report)).toEqual([
      `${rec.id} (eraser-near-miss): erased expected ["seed-line"], got []`,
      `${rec.id} (eraser-near-miss): surviving expected [], got ["seed-line"]`,
    ]);
    const fewer = { ...rec, fixture: { ...rec.fixture!, expectedOutcome: { committed: 1 } } };
    expect(checkOutcome(fewer, report)).toEqual([`${rec.id} (eraser-near-miss): committed expected 1, got 0`]);
  });

  it("keeps recordings without metadata valid and expecting nothing", () => {
    const plain = files.filter((f) => !load(f).fixture);
    expect(plain.length).toBeGreaterThan(0);
    for (const f of plain) expect(load(f).fixture).toBeUndefined();
    // Replay a synthetic plain recording to confirm runReplay returns no outcome without metadata;
    // the full multi-MB device recordings are already replayed by pencil-regression.test.ts.
    const sample = plain.find((f) => load(f).source !== "device") ?? plain[0];
    expect(runReplay(load(sample)).outcome).toBeUndefined();
  });
});
