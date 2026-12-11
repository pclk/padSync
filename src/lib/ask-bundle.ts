import type { Box } from "@/ink/geometry";
import { PAGE_WIDTH } from "@/lib/types";
import { MAX_BUNDLE_BYTES, pickSections, type ContextOptions, type Raster, type SectionInput, type SelectionInput } from "./context";
import { sectionPng, type RenderOmit } from "./export";
import { MAX_RENDER_PART, renderParts } from "./hints";
import { db } from "./db";
import type { SectionEntity, StrokeEntity, TextBoxEntity } from "./types";

// Browser half of the context bundle: reads notes, activity and renders from the local database
// and the DOM, then hands plain data to buildBundle (src/lib/context.ts).

export const hlcTime = (hlc: string) => Number(hlc.slice(0, 13)) || 0;

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function toRaster(blob: Blob): Promise<Raster> {
  const bmp = await createImageBitmap(blob);
  const r = { base64: await blobToBase64(blob), width: bmp.width, height: bmp.height };
  bmp.close();
  return r;
}

/** Longest side of a dialogue turn's picture of the handwriting (useDialogue.ts InkGate). */
export const INK_MAX_SIDE = 1600;

/** The raster scaled down so its longer side is at most `maxSide` (unchanged when it already is). */
export async function capRaster(r: Raster, maxSide = INK_MAX_SIDE): Promise<Raster> {
  const side = Math.max(r.width, r.height);
  if (side <= maxSide) return r;
  const k = maxSide / side;
  const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${r.base64}`)).blob());
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(r.width * k));
  canvas.height = Math.max(1, Math.round(r.height * k));
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"));
  return toRaster(blob);
}

/** Text-only inputs (no renders): cheap, used for the summary before anything is rendered. */
export async function gatherSections(sections: SectionEntity[]): Promise<SectionInput[]> {
  return Promise.all(
    sections.map(async (s) => {
      // Deleted children too: erasing ink is activity, and must invalidate a previewed render.
      const [strokes, texts] = await Promise.all([
        db.entities.where("[parentId+kind]").equals([s.id, "stroke"]).toArray() as Promise<StrokeEntity[]>,
        db.entities.where("[parentId+kind]").equals([s.id, "textbox"]).toArray() as Promise<TextBoxEntity[]>,
      ]);
      // hlc strings sort as clocks and every write gets a fresh one, so the latest child stamp plus
      // the counts identifies the section's state; the wall-clock ms alone can collide.
      let latest = "";
      for (const x of [...strokes, ...texts]) if (x.hlc > latest) latest = x.hlc;
      const lastActivity = Math.max(hlcTime(s.hlc), hlcTime(latest));
      const notes = texts.filter((t) => !t.deleted).sort((a, b) => a.data.y - b.data.y).map((t) => t.data.text);
      const inked = strokes.some((x) => !x.deleted);
      return { id: s.id, data: s.data, notes, lastActivity, inked, revision: `${s.hlc}|${latest}|${strokes.length}|${texts.length}` };
    }),
  );
}

/** Adds renders for the sections the options pick (scale 2 for a single section, else 1). */
export async function addRenders(inputs: SectionInput[], sections: SectionEntity[], o: ContextOptions, sectionEl: (id: string) => HTMLElement | undefined, selection?: SelectionInput | null, opts: { tile?: boolean } = {}) {
  if (!o.renders || o.scope === "selection") return inputs;
  // A whole book renders only the pages with ink (wantsRender in context.ts).
  const picked = new Set(pickSections(inputs, o, selection).filter((s) => !(o.reading && o.scope === "all" && s.inked === false)).map((s) => s.id));
  const scale = picked.size === 1 ? 2 : 1;
  const out: SectionInput[] = [];
  let used = 0;
  for (const input of inputs) {
    const el = sectionEl(input.id);
    const index = sections.findIndex((s) => s.id === input.id);
    const sec = sections[index];
    if (!picked.has(input.id) || !sec) {
      out.push(input);
      continue;
    }
    // Once the budget is spent, later renders would be dropped anyway: don't make them.
    if (used >= MAX_BUNDLE_BYTES) {
      out.push({ ...input, renderNote: "size limit" });
      continue;
    }
    // One at a time: rendering every section at once can exhaust memory on the iPad.
    // The render honours the toggles too: excluded notes or images must not leak through pixels.
    const slice = o.view?.slices.find((v) => v.sectionId === input.id);
    const omit = { notes: !o.notes, images: !o.images };
    const draw = (el: HTMLElement) => (slice
      ? cropSection(sec, el, { minX: o.view!.x0, maxX: o.view!.x1, minY: slice.y0, maxY: slice.y1 }, 2, omit, 0)
      : sectionPng(sec, el, scale, omit).then(toRaster));
    // A page the editor hasn't mounted (it mounts only those near the screen) is drawn off screen.
    const render = await (el ? draw(el) : import("@/components/PrintNotebook").then((m) => m.withOffscreenSection(sec, index, draw))).catch(() => null);
    used += render?.base64.length ?? 0;
    // A hint's tall section in parts, so the top and the bottom both stay legible (hints.ts).
    const parts = opts.tile && render && render.height > MAX_RENDER_PART ? await splitRaster(render).catch(() => null) : null;
    out.push({ ...input, render: parts ? null : render, renderParts: parts, renderNote: render ? undefined : "could not render" });
  }
  return out;
}

/** The render cropped to the lasso box (plus a margin), so a selection shows its context. */
export function cropSelection(section: SectionEntity, el: HTMLElement, box: Box, scale = 2, omit: RenderOmit = {}): Promise<Raster> {
  return cropSection(section, el, box, scale, omit, 24);
}

/** The render cropped to `box` (page units) plus `pad`. */
async function cropSection(section: SectionEntity, el: HTMLElement, box: Box, scale: number, omit: RenderOmit, pad: number): Promise<Raster> {
  return toRaster(await cropPng(section, el, box, scale, omit, pad));
}

/** The section's picture (page, text and ink) inside `box` (page units) plus `pad`, as a PNG. */
export async function cropPng(section: SectionEntity, el: HTMLElement, box: Box, scale = 2, omit: RenderOmit = {}, pad = 0): Promise<Blob> {
  const full = await createImageBitmap(await sectionPng(section, el, scale, omit));
  // A tall section comes back smaller than asked (the renderer caps a side at 16,384 px), so map
  // page units by the bitmap's actual scale, not the requested one.
  scale = full.width / PAGE_WIDTH;
  const x0 = Math.max(0, Math.floor((box.minX - pad) * scale));
  const y0 = Math.max(0, Math.floor((box.minY - pad) * scale));
  const x1 = Math.min(full.width, Math.ceil((box.maxX + pad) * scale));
  const y1 = Math.min(full.height, Math.ceil((box.maxY + pad) * scale));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, x1 - x0);
  canvas.height = Math.max(1, y1 - y0);
  canvas.getContext("2d")!.drawImage(full, x0, y0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  full.close();
  return new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"));
}

/** A raster cut into overlapping parts top to bottom (renderParts in hints.ts). */
export async function splitRaster(r: Raster): Promise<Raster[]> {
  const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${r.base64}`)).blob());
  try {
    const out: Raster[] = [];
    for (const part of renderParts(r.height)) {
      const c = document.createElement("canvas");
      c.width = r.width;
      c.height = part.h;
      c.getContext("2d")!.drawImage(bmp, 0, part.y, r.width, part.h, 0, 0, r.width, part.h);
      const blob = await new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("Could not split the render."))), "image/png"));
      out.push({ base64: await blobToBase64(blob), width: r.width, height: part.h });
    }
    return out;
  } finally {
    bmp.close();
  }
}
