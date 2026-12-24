import { getMeta, setMeta } from "./db";
import { clozeParts } from "./blocks";
import { pdfEngine } from "./pdf";
import type { ArtifactGeometry } from "./artifact-geometry";
import type { Block } from "./types";

// The web's side of canonical layout artifacts (native app plan §6.2, step 4.3): a printed
// page with ink on it is drawn from its revision's artifact when that artifact isn't this page's own
// layout (an iPad made it, or another engine, or an older renderer), so the ink, wherever it was
// written, stays on the line it was written on. A page with no ink, or whose artifact this very
// layout made, is drawn live as always.

declare const __RENDERER_DIGEST__: string;
const digest = typeof __RENDERER_DIGEST__ === "string" ? __RENDERER_DIGEST__ : "dev";

/** The producer name this page's own layout would have (the Mac app's maker uses the same renderer). */
export function ownLayoutProducer(ua = typeof navigator === "undefined" ? "" : navigator.userAgent): string {
  const webkit = /AppleWebKit/.test(ua) && !/(Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS)\//.test(ua);
  const mac = /Macintosh/.test(ua);
  return `${webkit ? "webkit" : "other"}-${mac ? "mac" : "web"}:2-${digest}`;
}

/** Whether the artifact is this page's own layout, so the live page is drawn instead. */
export const isOwnLayout = (geometry: Pick<ArtifactGeometry, "producer">) => geometry.producer === ownLayoutProducer();

export interface Artifact { revision: string; geometry: ArtifactGeometry; pdf: Blob }

const memory = new Map<string, Promise<Artifact | null>>();
const missingUntil = new Map<string, number>();

/** The revision's artifact: kept on this device, or fetched (then kept). Null if it has none yet. */
export function loadArtifact(revision: string): Promise<Artifact | null> {
  const known = memory.get(revision);
  if (known) return known;
  if ((missingUntil.get(revision) ?? 0) > Date.now()) return Promise.resolve(null);
  const task = (async () => {
    const kept = await getMeta<{ geometry: ArtifactGeometry; pdf: Blob }>(`artifact:${revision}`);
    if (kept) return { revision, ...kept };
    const g = await fetch(`/api/artifacts/${revision}`).catch(() => null);
    if (!g?.ok) {
      if (g?.status === 404) missingUntil.set(revision, Date.now() + 120_000);
      memory.delete(revision);
      return null;
    }
    const geometry = (await g.json()) as ArtifactGeometry;
    const p = await fetch(`/api/artifacts/${revision}/pdf`).catch(() => null);
    if (!p?.ok) { memory.delete(revision); return null; }
    const pdf = await p.blob();
    await setMeta(`artifact:${revision}`, { geometry, pdf }).catch(() => {});
    return { revision, geometry, pdf };
  })();
  memory.set(revision, task);
  return task;
}

/** Whether a page's artifact may be asked for again now (one that wasn't there is left alone for a while). */
export const askAgain = (revision: string) => void missingUntil.delete(revision);

/** The most pixels an artifact is drawn at in the browser: 256 MB while it draws. */
const MAX_IMAGE_PIXELS = 64_000_000;

/** The artifact's page, or its part between two y, as an image at `scale` device pixels per unit (pdf.js, vector to raster). */
export async function artifactImage(art: Artifact, scale: number, from = 0, to = art.geometry.snapshotHeight): Promise<string> {
  const pdf = await (await pdfEngine()).getDocument({ data: new Uint8Array(await art.pdf.arrayBuffer()), disableWorkerRendering: true } as never).promise;
  try {
    const page = await pdf.getPage(1);
    // A page of a whole chapter's slides is tall: past this many pixels a browser gives no canvas.
    const sharp = Math.min(scale, Math.sqrt(MAX_IMAGE_PIXELS / (art.geometry.width * (to - from))));
    const viewport = page.getViewport({ scale: sharp * art.geometry.width / page.getViewport({ scale: 1 }).width, offsetY: -from * sharp });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil((to - from) * sharp);
    await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport }).promise;
    const blob = await new Promise<Blob>((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("render failed"))), "image/png"));
    canvas.width = canvas.height = 0;
    return URL.createObjectURL(blob);
  } finally {
    void pdf.loadingTask.destroy();
  }
}

/** What the `n`th reveal chip of block `block` shows (as StudyBlocks.tsx's cards; the iPad's
 *  PageReveal.swift is the same rule). */
export function revealContent(blocks: Block[], block: number, n: number): { title: string; markdown: string } | null {
  const b = blocks[block] as Block | undefined;
  if (!b) return null;
  const numbered = (xs: string[]) => xs.map((x, i) => `${i + 1}. ${x}`).join("\n");
  switch (b.type) {
    case "steps": {
      if (n !== 0 || !b.blankWhy) return null;
      const lines = b.steps.map((s, i) => (s.why ? `${i + 1}. ${s.why}` : null)).filter(Boolean) as string[];
      return lines.length ? { title: "Reasons", markdown: lines.join("\n") } : null;
    }
    case "glossary":
      if (n !== 0 || !b.hideDefinitions) return null;
      return { title: "Definitions", markdown: b.terms.map((t) => `**${t.term}**: ${t.definition}${t.example ? ` _e.g._ ${t.example}` : ""}`).join("\n\n") };
    case "cloze": {
      if (n !== 0) return null;
      const answers = clozeParts(b.text).filter((p) => p.blank).map((p) => p.text);
      return answers.length ? { title: answers.length === 1 ? "Answer" : "Answers", markdown: numbered(answers) } : null;
    }
    case "recall": {
      const answered = b.items.map((i) => i.a).filter((a): a is string => !!a);
      return answered[n] !== undefined ? { title: "Answer", markdown: answered[n] } : null;
    }
    default:
      return null;
  }
}
