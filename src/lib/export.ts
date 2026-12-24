import { ensureNativePdfCached, pdfImage } from "./pdf";
import { canUseMacNative, nativeRenderSectionPng, type NativeVectorPageSpec } from "./mac-native";
import { pdfWidth } from "./pdf-meta";
import { strokeBox, unionBox } from "@/ink/geometry";
import { paintStrokes } from "@/ink/render";
import { studyBlockMarkdown } from "./blocks";
import { db } from "./db";
import { PageInk, pageInkOf } from "./page-ink";
import { everOnPage, liveChildren, pageChildren } from "./store";
import { shownStrokes } from "./layers";
import { PAGE_WIDTH, type ImageEntity, type SectionEntity, type StrokeEntity, type TextBoxEntity } from "./types";

export interface RenderOmit {
  /** Leave typed text boxes out of the image. */
  notes?: boolean;
  /** Leave images embedded in the printed content out of the image. */
  images?: boolean;
}

/** The lowest rendered text box (or note being typed) in a section, in its layout pixels; 0 without layout. */
export function textBoxBottom(sectionEl: HTMLElement): number {
  let bottom = 0;
  for (const el of sectionEl.querySelectorAll<HTMLElement>("[data-textbox]")) {
    const h = Math.max(el.offsetHeight, el.scrollHeight);
    if (!h) continue;
    // Text boxes sit directly in the section; otherwise add up offsets to it.
    let top = 0;
    for (let n: HTMLElement | null = el; n && n !== sectionEl; n = n.offsetParent as HTMLElement | null) top += n.offsetTop;
    bottom = Math.max(bottom, top + h);
  }
  return bottom;
}

// Renders a section (content + typed text + ink) onto an offscreen canvas cropped to what is on it.
// Caller is responsible for freeing canvas.width = canvas.height = 0 once encoded.
export async function sectionCanvas(section: SectionEntity, sectionEl: HTMLElement, scale = 2, omit: RenderOmit = {}): Promise<HTMLCanvasElement> {
  const { toCanvas } = await import("html-to-image");
  // As shown on this device: hidden handwriting layers left out, compared ones faint (FT-037).
  // On a page with lines open in it, everything where it shows there (page-ink.ts).
  const ink = pageInkOf(sectionEl) ?? new PageInk(section.id, null);
  const shown = await shownStrokes(section, ink);
  const strokes = [...shown.faint, ...shown.solid];
  const texts = omit.notes ? [] : ink.all(await pageChildren<TextBoxEntity>(section.id, "textbox"));
  const content = sectionEl.querySelector<HTMLElement>(".section-content");
  let contentBottom = 0;
  if (content) {
    // Ignore trailing blank answer space; it is only there to write in.
    const kids = [...content.children] as HTMLElement[];
    for (const k of kids) if (!k.dataset.space) contentBottom = Math.max(contentBottom, k.offsetTop + k.offsetHeight);
  }
  const inkBottom = unionBox(strokes.map(strokeBox))?.maxY ?? 0;
  // A note has no stored height: its wrapped text decides. Measure the rendered boxes (layout
  // pixels, the same under the editor's CSS zoom), with a line's height as the floor.
  const noteBottom = omit.notes ? 0 : textBoxBottom(sectionEl);
  const textBottom = Math.max(noteBottom, texts.reduce((m, t) => Math.max(m, t.data.y + 60), 0));
  // Pasted pictures are drawn from the page's own <img>s, like text boxes.
  const imageBottom = ink.all(await pageChildren<ImageEntity>(section.id, "image")).reduce((m, t) => Math.max(m, t.data.y + t.data.h), 0);
  const needed = Math.max(section.data.pdf?.height ?? 0, contentBottom, inkBottom, textBottom, imageBottom) + 48;
  // Blank space below what's on the page is cropped; a note running past the section's end isn't.
  const height = Math.ceil(Math.max(Math.min(sectionEl.offsetHeight, needed), noteBottom ? noteBottom + 48 : 0));

  const canvas = await toCanvas(sectionEl, {
    width: PAGE_WIDTH,
    height,
    pixelRatio: scale,
    backgroundColor: section.data.pdf ? "transparent" : "#ffffff",
    style: { boxShadow: "none", ...(section.data.pdf ? { backgroundColor: "transparent" } : {}) },
    filter: (node) =>
      !(node instanceof HTMLCanvasElement) &&
      !(node instanceof HTMLElement && (node.hasAttribute("data-pdf-background") || node.classList.contains("ink-surface") || node.hasAttribute("data-page-overlay") || (omit.notes && node.dataset.textbox) || (omit.images && node.dataset.blockImage))),
  });
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(canvas.width / PAGE_WIDTH, 0, 0, canvas.width / PAGE_WIDTH, 0, 0);
  if (section.data.pdf) {
    // Composite under DOM text boxes and ink, even for a page outside the viewport.
    ctx.globalCompositeOperation = "destination-over";
    ctx.drawImage(await pdfImage(section.data.pdf,scale),0,0,pdfWidth(section.data.pdf),section.data.pdf.height);
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0,0,PAGE_WIDTH,height);
    ctx.globalCompositeOperation = "source-over";
  }
  if (shown.faint.length) {
    ctx.save();
    ctx.globalAlpha = shown.opacity;
    paintStrokes(ctx, shown.faint);
    ctx.restore();
  }
  paintStrokes(ctx, shown.solid);
  return canvas;
}

/** True when a section can be drawn purely in Quartz (PDF page or blank/ruled/grid/dots + ink/text/images, no HTML/Markdown blocks). */
export function isPureQuartzSection(section: SectionEntity): boolean {
  const d = section.data;
  if (d.html) return false;
  if (d.blocks.length > 0) return false;
  if (!d.pdf && d.title) return false;
  return true;
}

/** Builds a native Quartz page spec for a pure-PDF or pure-ink section; returns null if ineligible or PDF cache fails. */
export async function buildNativeSectionSpec(
  section: SectionEntity,
  omit: RenderOmit = {},
  signal?: AbortSignal,
): Promise<NativeVectorPageSpec | null> {
  if (!canUseMacNative() || !isPureQuartzSection(section)) return null;
  const pdf = section.data.pdf;
  if (pdf) {
    const ok = await ensureNativePdfCached(pdf.documentId, signal).catch(() => false);
    if (!ok) return null;
  }
  const [shown, texts, images] = await Promise.all([
    shownStrokes(section),
    omit.notes ? Promise.resolve([] as TextBoxEntity[]) : liveChildren<TextBoxEntity>(section.id, "textbox"),
    liveChildren<ImageEntity>(section.id, "image"),
  ]);
  const allStrokes = [...shown.faint, ...shown.solid];
  const inkBottom = unionBox(allStrokes.map(strokeBox))?.maxY ?? 0;
  const textBottom = texts.reduce((m, t) => Math.max(m, t.data.y + 80), 0);
  const imageBottom = images.reduce((m, t) => Math.max(m, t.data.y + t.data.h), 0);
  const height = Math.ceil(Math.max(section.data.minHeight, pdf?.height ?? 0, inkBottom + 48, textBottom + 48, imageBottom + 48));
  return {
    width: PAGE_WIDTH,
    height,
    template: section.data.template,
    ...(pdf ? { pdf: { documentId: pdf.documentId, page: pdf.page, pdfWidth: pdfWidth(pdf), height: pdf.height } } : {}),
    strokes: [
      ...shown.faint.map((s) => ({ tool: s.data.tool, color: s.data.color, size: s.data.size, opacity: shown.opacity, pts: s.data.pts, input: s.data.input })),
      ...shown.solid.map((s) => ({ tool: s.data.tool, color: s.data.color, size: s.data.size, opacity: 1, pts: s.data.pts, input: s.data.input })),
    ],
    texts: texts.map((t) => ({ x: t.data.x, y: t.data.y, w: t.data.w, text: t.data.text, fontSize: t.data.fontSize, color: t.data.color })),
    images: images.map((im) => ({ x: im.data.x, y: im.data.y, w: im.data.w, h: im.data.h, src: im.data.src })),
  };
}

// Renders a section (content + typed text + ink) to a PNG, cropped to what is actually on it.
export async function sectionPng(section: SectionEntity, sectionEl: HTMLElement, scale = 2, omit: RenderOmit = {}): Promise<Blob> {
  if (canUseMacNative() && isPureQuartzSection(section)) {
    const spec = await buildNativeSectionSpec(section, omit);
    if (spec) {
      const native = await nativeRenderSectionPng(spec, scale);
      if (native) return native;
    }
  }
  const canvas = await sectionCanvas(section, sectionEl, scale, omit);
  try {
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png"));
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function copySectionImage(section: SectionEntity, sectionEl: HTMLElement) {
  // Safari needs the ClipboardItem created synchronously inside the click, with a promise.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": sectionPng(section, sectionEl) })]);
}

/** A section's text for the AI (`plain`: the page's words only, for checking quotes against it). */
export async function sectionSource(section: SectionEntity, includeSolution = false, plain = false): Promise<string> {
  const d = section.data;
  const lines: string[] = [];
  const head = [d.title, d.marks != null ? `[${d.marks} marks]` : null].filter(Boolean).join(" ");
  if (d.pdf) lines.push(`PDF: ${d.pdf.name}, page ${d.pdf.page}`, d.pdf.text);
  if (head) lines.push(`## ${head}`);
  if (d.html) {
    const { htmlText, sideText } = await import("./html-page");
    lines.push(plain ? htmlText(d.html.body) : sideText(d.html));
  }
  for (const b of d.blocks) {
    if (b.type === "markdown") lines.push(b.text);
    else if (b.type === "code") lines.push("```" + (b.language ?? "") + "\n" + b.code + "\n```");
    else if (b.type === "image") lines.push(b.src.startsWith("data:") ? `[image: ${b.alt ?? "figure"}]` : `![${b.alt ?? ""}](${b.src})`);
    else if (b.type === "divider") lines.push("---");
    else {
      const text = studyBlockMarkdown(b, includeSolution);
      if (text) lines.push(text);
    }
  }
  const texts = (await pageChildren<TextBoxEntity>(section.id, "textbox")).sort((a, b) => a.data.y - b.data.y);
  if (texts.length) lines.push("### My typed notes", ...texts.map((t) => t.data.text));
  if (includeSolution && d.solution) lines.push("### Reference solution (hidden from student)", d.solution);
  return lines.join("\n\n");
}

export interface SectionStats {
  strokes: number;
  erased: number;
  inkMs: number;
  spanMs: number;
  firstAt: number | null;
  focusEvents: number;
}

export async function sectionStats(sectionId: string): Promise<SectionStats> {
  const all = await everOnPage<StrokeEntity>(sectionId, "stroke");
  const live = all.filter((s) => !s.deleted);
  let inkMs = 0, first = Infinity, last = 0;
  for (const s of all) {
    const dur = s.data.pts[s.data.pts.length - 1] ?? 0;
    inkMs += dur;
    first = Math.min(first, s.data.t0);
    last = Math.max(last, s.data.t0 + dur);
  }
  const focusEvents = await db.events.where("[sectionId+type]").equals([sectionId, "focus"]).count();
  return {
    strokes: live.length,
    erased: all.length - live.length,
    inkMs,
    spanMs: all.length ? last - first : 0,
    firstAt: all.length ? first : null,
    focusEvents,
  };
}
