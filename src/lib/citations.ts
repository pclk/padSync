// Citations that open at their source (FT-017): a slide, a PDF page (and the region on it), a
// moment of a recording, or a notebook page. A chat reply cites with `[cite:c1]` in its text and a
// ```padsync-citations block at its end mapping each id to an anchor; a card keeps its anchor in
// `source.anchor`. Every anchor carries a label a person can read, so when the source can't be
// reached the reference is still shown in full, with why.

import type { CitationAnchor, Region } from "./citation-types";
export type { CitationAnchor, Region };

export const CITATIONS_FENCE = "padsync-citations";
const FENCE_RE = new RegExp("\\n?```" + CITATIONS_FENCE + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?:\\n|$)|$)");
/** `[cite:c1]` in a reply's text. */
export const CITE_TOKEN = /\[cite:([A-Za-z0-9_-]{1,32})\]/g;

const str = (v: unknown, max = 400) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** An anchor from untrusted JSON (a model's reply, a synced card), or null when it can't be one. */
export function parseAnchor(v: unknown): CitationAnchor | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const label = str(r.label, 200);
  if (!label) return null;
  const quote = str(r.quote, 1200);
  const common = { label, ...(quote ? { quote } : {}) };
  const where = { ...(str(r.sourceId, 120) ? { sourceId: str(r.sourceId, 120) } : {}), ...(str(r.documentId, 120) ? { documentId: str(r.documentId, 120) } : {}), ...(str(r.course, 80) ? { course: str(r.course, 80) } : {}), ...(str(r.path, 500) ? { path: str(r.path, 500) } : {}) };
  switch (r.kind) {
    case "excerpt":
      return quote ? { kind: "excerpt", label, quote } : null;
    case "pdf": {
      const page = num(r.page);
      if (!page || page < 1) return null;
      const g = r.region as Record<string, unknown> | undefined;
      const [x, y, w, h] = [num(g?.x), num(g?.y), num(g?.w), num(g?.h)];
      const region = x !== undefined && y !== undefined && w && h && w > 0 && h > 0 ? { x: clamp01(x), y: clamp01(y), w: clamp01(w), h: clamp01(h) } : undefined;
      return { kind: "pdf", ...where, page: Math.floor(page), ...(region ? { region } : {}), ...common };
    }
    case "slide": {
      const slide = num(r.slide);
      return slide && slide >= 1 ? { kind: "slide", ...where, slide: Math.floor(slide), ...common } : null;
    }
    case "recording": {
      const t = num(r.t), mod = str(r.module, 80), recordingId = str(r.recordingId, 120);
      if (t === undefined || t < 0 || !mod || !recordingId) return null;
      const end = num(r.end);
      return { kind: "recording", ...(where.sourceId ? { sourceId: where.sourceId } : {}), module: mod, recordingId, t, ...(end !== undefined && end > t ? { end } : {}), ...common };
    }
    case "section": {
      const notebookId = str(r.notebookId, 120), sectionId = str(r.sectionId, 120);
      // Older replies sometimes called a local file a section. Only its saved text can open.
      if (!notebookId || !sectionId) return quote ? { kind: "excerpt", label, quote } : null;
      return { kind: "section", notebookId, sectionId, ...(str(r.concept, 80) ? { concept: str(r.concept, 80) } : {}), ...common };
    }
    default:
      return null;
  }
}

/** The reply without its citations block, and the anchors in it by id (none when missing or malformed). */
export function splitCitations(output: string): { text: string; anchors: Map<string, CitationAnchor> } {
  const m = FENCE_RE.exec(output);
  const anchors = new Map<string, CitationAnchor>();
  if (!m) return { text: output, anchors };
  const text = (output.slice(0, m.index) + output.slice(m.index + m[0].length)).trimEnd();
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]);
  } catch {
    return { text, anchors };
  }
  const entries: [string, unknown][] = Array.isArray(raw)
    ? raw.map((a, i) => [String((a as Record<string, unknown>)?.id ?? `c${i + 1}`), a])
    : raw && typeof raw === "object" ? Object.entries(raw as Record<string, unknown>) : [];
  for (const [id, v] of entries.slice(0, 50)) {
    const a = parseAnchor(v);
    if (a && /^[A-Za-z0-9_-]{1,32}$/.test(id)) anchors.set(id, a);
  }
  return { text, anchors };
}

/** Writes anchors as the block a reply ends with (tests, and prompts showing the shape). */
export function citationsBlock(anchors: Record<string, CitationAnchor>) {
  return "```" + CITATIONS_FENCE + "\n" + JSON.stringify(anchors) + "\n```";
}

export const clock = (s: number) => {
  const t = Math.max(0, Math.round(s)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/** Where an anchor points, in words (its label, which always says it). */
export const anchorLabel = (a: CitationAnchor) => a.label;

/** What the device can reach to open an anchor. */
export interface ResolveEnv {
  /** A course source row's state, or undefined when this device doesn't know it. */
  sourceState(sourceId: string): "live" | "deleted" | undefined;
  /** Whether this device keeps the PDF (an imported notebook's, or a downloaded course's). */
  pdfCached(documentId: string): boolean;
  /** Whether the Mac bridge serves course files and recordings now. */
  bridge: boolean;
  /** Whether the notebook page exists here. */
  sectionExists(notebookId: string, sectionId: string): boolean;
}

export type Resolution =
  | { status: "ready"; via: "excerpt" | "cached-pdf" | "bridge-file" | "recording" | "section" }
  | { status: "unavailable"; reason: string };

/** How an anchor opens here, or why it can't (the viewer shows its reference then). */
export function resolveAnchor(a: CitationAnchor, env: ResolveEnv): Resolution {
  if (a.kind === "excerpt") return { status: "ready", via: "excerpt" };
  if (a.kind === "section") return env.sectionExists(a.notebookId, a.sectionId) ? { status: "ready", via: "section" } : { status: "unavailable", reason: "That page isn't in this notebook any more." };
  if (a.sourceId && env.sourceState(a.sourceId) === "deleted") return { status: "unavailable", reason: "The source was removed from the course." };
  if (a.kind === "recording") return env.bridge ? { status: "ready", via: "recording" } : { status: "unavailable", reason: "The recording is on your Mac: start padSync's bridge there to play it." };
  if (a.documentId && env.pdfCached(a.documentId)) return { status: "ready", via: "cached-pdf" };
  if (a.course && a.path) return env.bridge ? { status: "ready", via: "bridge-file" } : { status: "unavailable", reason: "The file is on your Mac: start padSync's bridge there, or download the course for offline study." };
  if (a.documentId) return { status: "unavailable", reason: "The PDF isn't on this device yet: open its notebook once online, or download the course for offline study." };
  return { status: "unavailable", reason: "This citation doesn't say where its source is." };
}

/** The page of a PDF or slide anchor. */
export const anchorPage = (a: CitationAnchor) => (a.kind === "pdf" ? a.page : a.kind === "slide" ? a.slide : 1);

// --- Opening one beside what cited it -------------------------------------------------------------

export const CITATION_EVENT = "padsync:citation";
export interface CitationRequest { anchor: CitationAnchor; origin: "chat" | "card" }

/** Asks the screen showing the answer or card to open the source beside it. */
export function openCitation(anchor: CitationAnchor, origin: CitationRequest["origin"]) {
  window.dispatchEvent(new CustomEvent<CitationRequest>(CITATION_EVENT, { detail: { anchor, origin } }));
}

/**
 * Turns the reply's `[cite:id]` tokens (in its rendered HTML) into buttons labelled with their
 * anchors. Tokens with no anchor stay as written. Returns the buttons, to undo.
 */
export function markCitations(root: HTMLElement, anchors: Map<string, CitationAnchor>): HTMLButtonElement[] {
  const made: HTMLButtonElement[] = [];
  if (!anchors.size) return made;
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (CITE_TOKEN.test(n.nodeValue ?? "") && !n.parentElement?.closest("code, pre")) texts.push(n as Text);
  CITE_TOKEN.lastIndex = 0;
  for (const t of texts) {
    const src = t.nodeValue ?? "";
    const parts: (string | HTMLButtonElement)[] = [];
    let last = 0;
    for (const m of src.matchAll(CITE_TOKEN)) {
      const a = anchors.get(m[1]);
      if (!a) continue;
      parts.push(src.slice(last, m.index));
      const b = root.ownerDocument.createElement("button");
      b.type = "button";
      b.className = "citation-chip";
      b.dataset.cite = m[1];
      b.dataset.citeKind = a.kind;
      b.textContent = a.label;
      b.title = `Open ${a.label}`;
      parts.push(b);
      made.push(b);
      last = m.index + m[0].length;
    }
    if (last === 0) continue;
    parts.push(src.slice(last));
    t.replaceWith(...parts);
  }
  return made;
}

// --- Anchors for quotes from the course's Reference pages ----------------------------------------

/** The page, slide or moment a citation's text names: "L09 notes.pdf, p. 14", "slide 4", "12:34". */
export function placeInCite(cite: string): { page?: number; slide?: number; t?: number } {
  const page = /\b(?:p|pp|page)\.?\s*(\d{1,4})/i.exec(cite);
  const slide = /\bslides?\s*(\d{1,4})/i.exec(cite);
  const time = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/.exec(cite);
  const t = time ? (time[3] !== undefined ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : Number(time[1]) * 60 + Number(time[2])) : undefined;
  return { ...(page ? { page: Number(page[1]) } : {}), ...(slide ? { slide: Number(slide[1]) } : {}), ...(t !== undefined ? { t } : {}) };
}

interface QuotedSource { id: string; path: string; deleted?: boolean }
const normText = (s: string) => s.replace(/\s+/g, " ").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").trim().toLowerCase();

/**
 * Where a quote from the course's Reference comes from, as an anchor: the passage holding it
 * (`data-source`, the lecture clip's `data-t` and `data-watch`), its source's file, and the page,
 * slide or moment its citation names. Null when the quote isn't found in `bodies` (it then keeps
 * its plain reference).
 */
export function anchorForQuote(quote: string, cite: string | undefined, bodies: string[], o: { course?: string; sources: QuotedSource[] }): CitationAnchor | null {
  const want = normText(quote).slice(0, 160);
  if (want.length < 12) return null;
  for (const body of bodies) {
    const tpl = document.createElement("template");
    tpl.innerHTML = body;
    for (const el of tpl.content.querySelectorAll<HTMLElement>("[data-source]")) {
      if (!normText(el.textContent ?? "").includes(want)) continue;
      const sourceId = el.getAttribute("data-source")!.split(/\s+/)[0];
      const src = o.sources.find((s) => s.id === sourceId);
      const caption = el.querySelector("figcaption, .cite")?.textContent ?? "";
      const label = (cite || caption.split("·")[0] || src?.path.split("/").pop() || "Source").trim().slice(0, 200);
      const place = placeInCite(cite || caption);
      const watch = el.querySelector("[data-watch]")?.getAttribute("data-watch") ?? undefined;
      const w = watch && /^\/watch\/([^/]+)\/([^/?]+)/.exec(watch);
      const t = el.hasAttribute("data-t") ? Number(el.getAttribute("data-t")) : place.t;
      const q = quote.slice(0, 1200);
      if (w && t !== undefined) return { kind: "recording", sourceId, module: decodeURIComponent(w[1]), recordingId: decodeURIComponent(w[2]), t, label, quote: q };
      const where = { sourceId, ...(o.course && src ? { course: o.course, path: src.path } : {}) };
      if (src && /\.(pptx?|key)$/i.test(src.path) && (place.slide ?? place.page)) return { kind: "slide", ...where, slide: (place.slide ?? place.page)!, label, quote: q };
      return { kind: "pdf", ...where, page: place.page ?? place.slide ?? 1, label, quote: q };
    }
  }
  return null;
}
