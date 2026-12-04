import type { Book } from "./epub";
import type { HtmlPageParse } from "./html-page";
import { PAGE_WIDTH, type SectionEntity, type TextBoxData } from "./types";

// What a conversion lost, and where (FT-016): an import (EPUB, HTML page) or an export (notebook
// PDF) is checked before anything is written or downloaded, and the preview shows each issue at its
// page so it can be compared with the source, then cancelled with nothing changed or kept anyway.

export type IssueKind =
  | "missing-math"
  | "unsupported-math"
  | "missing-illustration"
  | "svg-fallback"
  | "cropped-annotation"
  | "collapsed-page"
  | "omitted-html"
  | "oversized-section";

export interface FidelityIssue {
  id: string;
  severity: "warning" | "error";
  kind: IssueKind;
  pageIndex: number;
  /** Where, in words: "Chapter 2 · The Krebs cycle", "Section 5". */
  locationLabel: string;
  detail: string;
}

export interface ConversionReport {
  direction: "import" | "export";
  sourceName: string;
  totalPages: number;
  pages: { index: number; label: string; previewSnippet?: string }[];
  issues: FidelityIssue[];
}

export const KIND_LABEL: Record<IssueKind, string> = {
  "missing-math": "Equation missing",
  "unsupported-math": "Equation shown as plain text",
  "missing-illustration": "Picture missing",
  "svg-fallback": "Illustration kept as its description",
  "cropped-annotation": "Note cut off at the page edge",
  "collapsed-page": "Folded away in Questions only",
  "omitted-html": "Page content left out",
  "oversized-section": "Page split to fit",
};

const issue = (i: number, r: Omit<FidelityIssue, "id">): FidelityIssue => ({ id: `${r.kind}-${r.pageIndex}-${i}`, ...r });

/** An EPUB as parseEpub read it: each chapter a page, each diagnostic an issue at its chapter. */
export function bookReport(sourceName: string, book: Book): ConversionReport {
  const pages = book.chapters.map((c, index) => ({ index, label: c.title, previewSnippet: snippet(c.blocks.map((b) => ("text" in b ? b.text : "")).join(" ")) }));
  const issues = (book.diagnostics ?? []).map((d, i) =>
    issue(i, { severity: "warning", kind: d.kind, pageIndex: d.chapter, locationLabel: `Chapter ${d.chapter + 1} · ${d.chapterTitle}`, detail: d.detail }));
  return { direction: "import", sourceName, totalPages: pages.length, pages, issues };
}

/** A padSync HTML page as parseHtmlPage split it: pictures that can't load, and its warnings. */
export function htmlReport(sourceName: string, page: HtmlPageParse): ConversionReport {
  const issues: FidelityIssue[] = [];
  const pages = page.sections.map((s, index) => {
    const body = s.html?.body ?? "";
    const label = s.title ?? `Section ${index + 1}`;
    // What sanitising dropped here (parseHtmlPage saw the page before it): pictures that can't load, embeds.
    for (const d of page.diagnostics ?? []) {
      if (d.section === index) issues.push(issue(issues.length, { severity: "warning", kind: d.kind, pageIndex: index, locationLabel: `Section ${index + 1} · ${label}`, detail: d.detail }));
    }
    if (!body.replace(/<[^>]*>/g, "").trim() && !/<(img|svg)\b/i.test(body)) {
      issues.push(issue(issues.length, { severity: "error", kind: "omitted-html", pageIndex: index, locationLabel: `Section ${index + 1} · ${label}`, detail: "nothing on this page survived the import" }));
    }
    return { index, label, previewSnippet: snippet(body.replace(/<[^>]*>/g, " ")) };
  });
  for (const w of page.warnings) {
    if (/too large to sync/.test(w)) issues.push(issue(issues.length, { severity: "warning", kind: "oversized-section", pageIndex: 0, locationLabel: "The page", detail: w }));
    else if (/Scripts were removed/.test(w)) issues.push(issue(issues.length, { severity: "warning", kind: "omitted-html", pageIndex: 0, locationLabel: "The page", detail: w }));
  }
  return { direction: "import", sourceName, totalPages: pages.length, pages, issues };
}

/**
 * A notebook about to be exported as a PDF: pages the editor folds away (Questions only) are still
 * exported, and said so; notes reaching past the page's edge are cut there; an imported page whose
 * content is empty would print blank; a picture that can't load prints as nothing.
 */
export function exportReport(sourceName: string, sections: SectionEntity[], o: { hidden?: ReadonlySet<string>; textboxes?: ReadonlyMap<string, TextBoxData[]> } = {}): ConversionReport {
  const issues: FidelityIssue[] = [];
  const pages = sections.map((s, index) => {
    const label = s.data.title ?? `Page ${index + 1}`;
    const where = `Page ${index + 1}${s.data.title ? ` · ${s.data.title}` : ""}`;
    if (o.hidden?.has(s.id)) issues.push(issue(issues.length, { severity: "warning", kind: "collapsed-page", pageIndex: index, locationLabel: where, detail: "folded away by Questions only on screen; the PDF includes it" }));
    const html = s.data.html;
    if (html && !html.body.replace(/<[^>]*>/g, "").trim() && !/<(img|svg)\b/i.test(html.body)) {
      issues.push(issue(issues.length, { severity: "error", kind: "omitted-html", pageIndex: index, locationLabel: where, detail: "the imported page has no content and would print blank" }));
    }
    for (const b of s.data.blocks ?? []) {
      if (b.type === "image" && !/^(https:|data:image\/)/i.test(b.src)) {
        issues.push(issue(issues.length, { severity: "warning", kind: "missing-illustration", pageIndex: index, locationLabel: where, detail: `a picture${b.alt ? ` ("${b.alt.slice(0, 60)}")` : ""} can't be loaded and prints as nothing` }));
      }
    }
    for (const t of o.textboxes?.get(s.id) ?? []) {
      if (t.x < 0 || t.x + t.w > PAGE_WIDTH) {
        issues.push(issue(issues.length, { severity: "warning", kind: "cropped-annotation", pageIndex: index, locationLabel: where, detail: `the note "${t.text.split("\n")[0].slice(0, 40)}" reaches past the page edge and is cut there` }));
      }
    }
    return { index, label };
  });
  return { direction: "export", sourceName, totalPages: pages.length, pages, issues };
}

/** A PDF as read for import: its pages and their text, to compare before uploading. A PDF keeps its
 *  pages as they are (drawn from the file itself), so nothing is lost in converting it. */
export function pdfReport(sourceName: string, pages: { text: string }[]): ConversionReport {
  return { direction: "import", sourceName, totalPages: pages.length, pages: pages.map((p, index) => ({ index, label: `Page ${index + 1}`, previewSnippet: snippet(p.text) })), issues: [] };
}

/** Counts by kind, for the preview's summary line. */
export function issueCounts(r: ConversionReport): { kind: IssueKind; label: string; count: number }[] {
  const by = new Map<IssueKind, number>();
  for (const i of r.issues) by.set(i.kind, (by.get(i.kind) ?? 0) + 1);
  return [...by].map(([kind, count]) => ({ kind, label: KIND_LABEL[kind], count }));
}

function snippet(text: string) {
  const t = text.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 140) : undefined;
}
