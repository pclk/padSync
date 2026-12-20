// Where a citation points (FT-017); src/lib/citations.ts parses, resolves and opens them.

export type Region = { x: number; y: number; w: number; h: number };

export type CitationAnchor =
  | { kind: "excerpt"; label: string; quote: string }
  | { kind: "pdf"; sourceId?: string; documentId?: string; course?: string; path?: string; page: number; region?: Region; label: string; quote?: string }
  | { kind: "slide"; sourceId?: string; documentId?: string; course?: string; path?: string; slide: number; label: string; quote?: string }
  | { kind: "recording"; sourceId?: string; module: string; recordingId: string; t: number; end?: number; label: string; quote?: string }
  | { kind: "section"; notebookId: string; sectionId: string; concept?: string; label: string; quote?: string };
