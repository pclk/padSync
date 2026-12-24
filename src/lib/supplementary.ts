// Supplementary files: kept with the course and never processed (docs/developer/10-courses-and-pipeline.md,
// "Supplementary files"). A textbook the Mac recognised is one by itself, and still joins every week
// it covers. Any other file is one when you mark it, and then nothing in it goes into the lessons.
import type { SourceData, SourceState } from "./types";

type File = Pick<SourceData, "state" | "fingerprint" | "textbook" | "supplementary">;

/** A textbook the Mac recognised. It needs no week or page range: its sections are matched to every week. */
export const isTextbook = (d: Pick<File, "textbook" | "fingerprint">) => !!d.textbook && d.textbook === d.fingerprint;

export type SourceStatus = SourceState | "supplementary";

/** What a file shows as, and is counted and filtered by. */
export const sourceStatus = (d: File): SourceStatus => (d.state !== "deleted" && (d.supplementary || isTextbook(d)) ? "supplementary" : d.state);

/** Waiting to be read: new, changed or failed, and not supplementary. */
export const needsProcessing = (d: File) => ["new", "changed", "failed"].includes(sourceStatus(d));
