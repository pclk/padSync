import type { ArtifactGeometry } from "./artifact-geometry";
import type { InkBox } from "./page-opening";
import type { FoldData } from "./types";

/** A handle sits at the bottom of the added paper. 'at' is the cut on the original, closed page.
 *  'space' is the blank part left below the print. 'used' is the part occupied by open replies.
 *  'rule': where a dotted line crosses the page, when the block above or below is a question. */
export interface Divider { key: string; blockKey?: string; at: number; y: number; space: number; used?: number; keep: string[]; rule?: number }

/** What a question's own drop-downs are called (bridge/pages.ts). A layout names no block, but a question
 *  is the one with its answer folded under it, on pages already printed too. */
export const REPLY = /^(Hint|Answer|Solution|Worked solution|Check your guess|Selected printed answers|Printed answers for .*|AI solution(?: for .*)?)$/;
/** Half the padding of a question's box, which an older PDF's cuts don't know about (lessonCuts). */
const HALF_PAD = 4.5;

/** For each of a page's cuts, in order: how far from it the line goes, or undefined without a question on
 *  either side. An older PDF's cut is halfway between words, so beside a question's box it's on the border. */
export function questionRules(g: ArtifactGeometry, cuts: { at: number }[]): (number | undefined)[] {
  const older = !g.actions.some(a => a.kind === "spacing");
  const boxes = g.actions.filter(a => a.h > 0 && (a.kind === "problem" || a.kind === "source"));
  /** By block: how much of its edge the cuts around it missed. */
  const asks = new Map<number, number>();
  for (const a of g.actions) {
    if (a.h <= 0 || !(a.kind === "problem" || (a.kind === "fold" && REPLY.test(String(a.data?.text ?? ""))))) continue;
    const y = a.y + a.h / 2, i = cuts.findIndex(c => y < c.at);
    asks.set(i < 0 ? cuts.length : i, older && !boxes.some(b => y > b.y && y < b.y + b.h) ? HALF_PAD : 0);
  }
  return cuts.map((_, i) => asks.has(i) || asks.has(i + 1) ? (asks.get(i) ?? 0) - (asks.get(i + 1) ?? 0) : undefined);
}

export function lessonCuts(g: ArtifactGeometry): { key: string; at: number }[] {
  const cuts = g.actions.flatMap(a => a.kind === "spacing" && typeof a.data?.key === "string" ? [{ key: a.data.key, at: a.y }] : []);
  if (cuts.length || !g.producer || g.actions.some(a => a.kind === "spacing")) return cuts;
  // Older immutable PDFs have no block boundaries. Use the whitespace between printed runs,
  // treating each source (including a textbook image), problem and summary as a single box.
  const boxes = [...g.text, ...g.actions.filter(a => ["source", "problem", "fold"].includes(a.kind))]
    .filter(a => a.h > 0 && a.w > 0).sort((a, b) => a.y - b.y);
  let bottom = 0, last = 0;
  for (const b of boxes) {
    const gap = b.y - bottom, at = Math.round((bottom + b.y) * 50) / 100;
    if (bottom && gap >= 16 && gap < 55 && at >= last + 54) {
      cuts.push({ key: "5ace0000-" + cuts.length, at });
      last = at;
    }
    bottom = Math.max(bottom, b.y + b.h);
  }
  return cuts;
}

/** The browser can switch from live HTML to a previously printed PDF after the
 *  first annotation. Pair old cuts with measured block edges only across that boundary. */
export function matchCuts(g: ArtifactGeometry, rows: FoldData[]) {
  const cuts = lessonCuts(g).map(c => ({ ...c, blockKey: c.key }));
  const used = new Set(rows.map(r => r.key));
  for (const r of rows) {
    if (!r.space || r.at === undefined || cuts.some(c => c.key === r.key)) continue;
    const legacy = r.key.startsWith("5ace0000-"), at = r.at;
    const nearest = cuts.filter(c => !used.has(c.key) && c.key.startsWith("5ace0000-") !== legacy)
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
    if (nearest && Math.abs(nearest.at - at) < 48) nearest.key = r.key;
  }
  return cuts;
}

/** Fit (no delta) follows the rest of a note crossing the cut. A drag moves later notes
 *  with their questions. Neither can remove paper that's still being written on. */
export function resizeSpace(d: Divider, ink: InkBox[], column: number, line: number, delta?: number): FoldData {
  const keep = new Set(d.keep);
  const top = d.y - d.space;
  let bottom = -Infinity, floor = top;
  for (const b of ink) {
    if (b.start > d.y + 3 && !keep.has(b.id)) continue;
    if (b.x0 >= column - 10) bottom = Math.max(bottom, b.y1);
    if (b.y1 > top) floor = Math.max(floor, b.y1 + 4);
  }
  if (delta === undefined) {
    for (const b of ink.filter(b => b.x0 >= column - 10 && b.start > d.y + 3).sort((a,b) => a.y0 - b.y0)) {
      if (b.y0 > bottom + line || b.y0 > d.y + 900) break;
      keep.add(b.id);
      bottom = Math.max(bottom, b.y1);
    }
  }
  // A reply can end between ruled lines. The drag delta already snapped at the handle.
  const desired = delta === undefined ? Math.round((bottom + line - top) / line) * line : d.space + delta;
  const blank = Math.max(0, Math.ceil((floor - top) / line) * line, desired);
  const space = Math.round(((d.used ?? 0) + blank) * 100) / 100;
  return { key: d.key, at: d.at, open: space > 0, space, ...(keep.size ? { keep: [...keep].sort() } : {}) };
}

export const AUTO_SPACE_KEY = "padsync.autoLessonSpace";

export function growth(dividers: Divider[], owner: string, start: number, bottom: number, line: number) {
  const d = dividers.find(d => start <= d.y);
  if (!d || bottom < d.y - line || (owner && !owner.endsWith("-" + d.key))) return null;
  return { d, delta: Math.max(3, Math.ceil((bottom - d.y) / line) + 2) * line };
}
