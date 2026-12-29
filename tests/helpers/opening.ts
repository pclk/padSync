import type { ArtifactGeometry } from "@/lib/artifact-geometry";
import { foldKeys, type SheetFold } from "@/lib/page-opening";

/** A page of lines and what they hold: `body` is the height of a drop-down's own words, `inner` its drop-downs. */
export interface F { title: string; gap: number; body: number; wide?: boolean; inner?: F[] }

/** The page's two layouts, as the renderer measures them: lines 16 tall (or rows of `line`), closed and all open. */
export function pages(folds: F[], tail = 200, line = 16): { closed: ArtifactGeometry; sheet: ArtifactGeometry; keys: string[] } {
  const flat: F[] = [];
  const collect = (list: F[]) => list.forEach((f) => { flat.push(f); collect(f.inner ?? []); });
  collect(folds);
  const keys = foldKeys(flat.map((f) => f.title));
  const geometry = (open: boolean): ArtifactGeometry => {
    const g: ArtifactGeometry = { v: 1, producer: "t", width: 1376, contentHeight: 0, snapshotHeight: 0, blocks: [], actions: [], text: [] };
    const lay = (list: F[], y: number, up: number | null, seen: boolean): number => {
      for (const f of list) {
        y += f.gap;
        const n = flat.indexOf(f), box = seen ? { x: 64, y, w: 629, h: line } : { x: 0, y: 0, w: 0, h: 0 };
        const action = { kind: "fold", ...box, data: { text: f.title, ...(line > 16 ? { row: true } : {}) } as Record<string, unknown> };
        g.actions.push(action);
        if (seen) { g.text.push({ x: 78, y: y + (line - 16) / 2, w: 90, h: 16, t: f.title }); y += line; }
        if (!open) { lay(f.inner ?? [], 0, n, false); continue; }
        const from = y;
        g.text.push({ x: 64, y: y + 2, w: 200, h: 10, t: `in ${f.title}` });
        y = lay(f.inner ?? [], y + f.body / 2, n, true) + f.body / 2;
        action.data.fold = { key: keys[n], y: from, h: y - from, up, ...(f.wide ? { wide: true } : {}), mark: line > 16 ? 0 : 13, color: "#2f6fdf" } satisfies SheetFold;
      }
      return y;
    };
    const end = lay(folds, 0, null, true) + tail;
    return { ...g, contentHeight: end, snapshotHeight: end };
  };
  return { closed: geometry(false), sheet: geometry(true), keys };
}
export const LESSON: F[] = [
  { title: "Slide · p. 6", gap: 100, body: 400 },
  { title: "Hint", gap: 200, body: 50 },
  { title: "Answer", gap: 5, body: 300, inner: [{ title: "Slide · p. 7", gap: 0, body: 420 }, { title: "Slide · p. 8", gap: 10, body: 100 }] },
  { title: "Book pages", gap: 150, body: 900, wide: true },
  { title: "Answer", gap: 80, body: 60 },
];
