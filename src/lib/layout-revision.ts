import { hasMatrixFraction } from "./matrix-rows";
import { PAGE_WIDTH, type SectionData } from "./types";

// A section's layout revision (native app plan §6.2, step 4.2): the hash of everything that
// decides where its printed content sits under ink. Two devices with the same revision draw the same
// canonical artifact (src/lib/artifacts.ts), so handwriting stays on the line it was written on.
//
// Keyed by content, not by the row's stamp: rewriting a row (a reading position, a moved section)
// keeps its revision, and nothing about layout is ever written back into the row. The renderer's
// own version is deliberately left out: an artifact made by an older renderer stays the one drawn,
// so an update never reflows annotated pages behind the user's back. The one change that names its pages
// anew is `rows`: matrices with stacked fractions, whose lines ran into each other before Dec 2026. No page
// that had one had been written on. The other is `folds`: drop-downs whose lines are full-height rows, since
// 29 Dec 2026. Pages that had been written on carry `compactRows` and keep their layout until their ink is moved.
//
// Ported in ios/Packages/PadModel/Sources/PadModel/LayoutRevision.swift (goldens: tests/golden/layout.golden.ts).

/** Bumped only when the inputs below change meaning (never for a renderer update). */
export const LAYOUT_REVISION_VERSION = 1;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON with every object's keys sorted (UTF-16 order, as `Array.prototype.sort`), undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/** What a section's printed content is made of: the fields SectionContent.tsx draws, nothing else. */
export function layoutInputs(data: Partial<SectionData>, index: number): Json {
  const header = !data.pdf && !!(data.title || data.marks != null || data.timeLimitMinutes != null || data.kind || data.objectives?.length || data.sources?.length);
  const pick = <K extends keyof SectionData>(k: K) => (data[k] === undefined ? null : (data[k] as unknown as Json));
  return {
    v: LAYOUT_REVISION_VERSION,
    width: PAGE_WIDTH,
    pdf: !!data.pdf,
    // The header's fallback title is the section's number; only then does its place matter.
    index: header && !data.title ? index : null,
    title: header ? pick("title") : null,
    kind: header ? pick("kind") : null,
    marks: header ? pick("marks") : null,
    timeLimitMinutes: header ? pick("timeLimitMinutes") : null,
    tags: header ? pick("tags") : null,
    sources: header ? ((data.sources ?? []).map((s) => ({ name: s.name ?? null, pages: s.pages ?? null })) as Json) : null,
    objectives: header ? pick("objectives") : null,
    blocks: pick("blocks"),
    margin: pick("margin"),
    html: pick("html"),
    book: !!data.chapter,
    ...(hasMatrixFraction(data.html?.body) || hasMatrixFraction(data.blocks) ? { rows: 2 } : {}),
    ...(!data.compactRows && data.html?.body?.includes("<summary") ? { folds: 2 } : {}),
  };
}

/** SHA-256 of the canonical inputs, hex, first 32 characters. */
export async function layoutRevision(data: Partial<SectionData>, index: number): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(layoutInputs(data, index)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether a section has printed content to lay out at all (PDF pages alone are drawn from the PDF). */
export function hasPrintedContent(data: Partial<SectionData>): boolean {
  if (data.html) return true;
  if (data.margin) return true;
  if (data.blocks?.length) return true;
  if (data.pdf) return false;
  return !!(data.title || data.marks != null || data.timeLimitMinutes != null || data.kind || data.objectives?.length || data.sources?.length);
}
