// A note resting on a passage that changed in a revised source (FT-030, src/lib/evidence-diff.ts).
// Its own module with no imports, so the shared types (src/lib/types.ts) can name it cheaply.

export interface EvidenceReviewFlag {
  id: string;
  sourceId: string;
  concept?: string;
  targetKind: "textbox" | "section" | "study";
  targetId: string;
  /** The section the note sits on (a text box's page), to show the flag beside it. */
  sectionId?: string;
  /** The sentence of your note that rests on the passage, verbatim. */
  affectedClaim: string;
  oldPassage: string;
  newPassage: string;
  oldCite: string;
  newCite: string;
  summary: string;
  status: "open" | "reviewed" | "dismissed";
  createdAt: number;
}
