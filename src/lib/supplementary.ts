// Supplementary files: kept with the course and never processed (docs/developer/10-courses-and-pipeline.md,
// "Supplementary files"). A textbook, recognised by the Mac or marked by you, is one by itself, and still
// joins every week it covers. Any other file is one when you mark it, and then nothing in it goes
// into the lessons.
import type { SourceData, SourceState } from "./types";

type File = Pick<SourceData, "state" | "fingerprint" | "textbook" | "isBook" | "supplementary">;

const recognised = (d: Pick<File, "textbook" | "fingerprint">) => !!d.textbook && d.textbook === d.fingerprint;

/** A textbook, by the Mac's reckoning unless you said. It needs no week or page range: its sections are matched to every week. */
export const isTextbook = (d: Pick<File, "textbook" | "fingerprint" | "isBook">) => d.isBook ?? recognised(d);

/** How the course uses a file: read for the lessons, matched to every week as a textbook, or only kept. */
export type FileUse = "lessons" | "textbook" | "supplementary";
export const fileUse = (d: File): FileUse => (isTextbook(d) ? "textbook" : d.supplementary ? "supplementary" : "lessons");

/** The file's data with its use changed. Your word stays when the file is replaced by another edition. */
export function withUse(d: SourceData, use: FileUse): SourceData {
  const { supplementary: _s, isBook: _b, ...rest } = d;
  void _s; void _b;
  if (use === "textbook") return { ...rest, isBook: true };
  const plain = recognised(d) || (d.isBook === false) ? { ...rest, isBook: false } : rest;
  if (use === "supplementary") return { ...plain, supplementary: true };
  // It was only ever used as a book, so it still has to be read.
  return isTextbook(d) ? { ...plain, state: d.state === "deleted" ? "deleted" : "new", processed: undefined } : plain;
}

export type SourceStatus = SourceState | "supplementary";

/** What a file shows as, and is counted and filtered by. */
export const sourceStatus = (d: File): SourceStatus => (d.state !== "deleted" && (d.supplementary || isTextbook(d)) ? "supplementary" : d.state);

/** Waiting to be read: new, changed or failed, and not supplementary. */
export const needsProcessing = (d: File) => ["new", "changed", "failed"].includes(sourceStatus(d));
