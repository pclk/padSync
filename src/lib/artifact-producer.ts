import { inMacApp } from "./mac-app";
import { hasPrintedContent, layoutRevision } from "./layout-revision";
import { sheetRevision } from "./page-opening";
import { listNotebooks, liveSections } from "./store";
import type { SectionEntity } from "./types";
import type { ArtifactGeometry } from "./artifact-geometry";

// The Mac app makes the canonical artifacts (native app plan §6.2, step 4.3) for the printed
// pages on this account: the vector PDF of each page as the Mac lays it out, with its geometry,
// so an iPad that opens the page draws exactly what the Mac shows and ink written on either stays
// on the same line. The app draws them with an offscreen WebKit loading the same renderer the iPad
// app bundles (mac/PadSyncMac/Web/ArtifactMaker.swift); this loop, in the page, finds the pages
// that have none and uploads what the app made. Write-once on the Worker: a page that already has
// one (made by an iPad first, say) keeps it.
//
// A page with drop-downs has a second one, its fold sheet: the page with all of them open, which each
// device takes what a line holds out of when it opens in the page (src/lib/page-opening.ts).
//
// Only in the Mac app: a browser tab has no way to make a vector PDF of a page, so in a tab this does
// nothing. An iPad or iPhone makes the ones it opens that no device has (ios/PadSync/Render/PageMaker.swift).

interface MakerHandler { postMessage(message: unknown): Promise<unknown> }
const maker = (): MakerHandler | undefined =>
  (typeof window === "undefined" ? undefined : (window as { webkit?: { messageHandlers?: { padsyncMacArtifact?: MakerHandler } } }).webkit?.messageHandlers?.padsyncMacArtifact);

/** Whether this page can make artifacts. */
export const canMakeArtifacts = () => inMacApp() && !!maker();

/** Revisions this page made or found made, so a pass doesn't ask again. */
const known = new Set<string>();
const PASS_LIMIT = 40;
const PASS_EVERY_MS = 5 * 60_000;

export interface ProducerPass { checked: number; made: number; existing: number; failed: number; revisions: string[] }

/** One pass: every printed page's revision, the ones the Worker has no artifact for, made and sent (up to PASS_LIMIT). */
export async function produceArtifacts(opts: { limit?: number; notebookIds?: string[] } = {}): Promise<ProducerPass> {
  const pass: ProducerPass = { checked: 0, made: 0, existing: 0, failed: 0, revisions: [] };
  const make = maker();
  if (!make) return pass;
  const notebooks = (await listNotebooks())
    .filter((n) => !opts.notebookIds || opts.notebookIds.includes(n.id))
    // Recently opened first: the pages someone is about to write on.
    .sort((a, b) => ((b.data as { lastOpenedAt?: number }).lastOpenedAt ?? 0) - ((a.data as { lastOpenedAt?: number }).lastOpenedAt ?? 0));
  const todo: { section: SectionEntity; index: number; rev: string; sheet?: true }[] = [];
  for (const nb of notebooks) {
    const sections = await liveSections(nb.id);
    for (const [index, section] of sections.entries()) {
      if (!hasPrintedContent(section.data)) continue;
      const rev = await layoutRevision(section.data, index);
      if (!known.has(rev)) todo.push({ section, index, rev });
      if (!section.data.html?.body.includes("<details")) continue;
      const sheet = await sheetRevision(rev);
      if (!known.has(sheet)) todo.push({ section, index, rev: sheet, sheet: true });
    }
  }
  pass.checked = todo.length;
  if (!todo.length) return pass;
  const have: Record<string, string> = {};
  for (let i = 0; i < todo.length; i += 1000) {
    const res = await fetch("/api/artifacts/have", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revs: todo.slice(i, i + 1000).map((t) => t.rev) }) }).catch(() => null);
    if (!res?.ok) return pass;
    Object.assign(have, ((await res.json()) as { have: Record<string, string> }).have);
  }
  let budget = opts.limit ?? PASS_LIMIT;
  for (const t of todo) {
    if (have[t.rev]) { known.add(t.rev); pass.existing++; continue; }
    if (budget-- <= 0) break;
    try {
      const made = (await make.postMessage({ section: { id: t.section.id, kind: "section", hlc: t.section.hlc, data: t.section.data }, index: t.index, ...(t.sheet ? { sheet: true } : {}) })) as { pdf: string; geometry: ArtifactGeometry } | null;
      if (!made?.pdf) { pass.failed++; continue; }
      const res = await fetch(`/api/artifacts/${t.rev}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(made) });
      if (res.status === 201 || res.status === 409) {
        known.add(t.rev);
        if (res.status === 201) { pass.made++; pass.revisions.push(t.rev); } else pass.existing++;
      } else pass.failed++;
    } catch {
      pass.failed++;
    }
  }
  return pass;
}

let running: Promise<ProducerPass> | null = null;

/** Runs a pass now unless one is under way; the pass under way otherwise. */
export function producePass(opts?: Parameters<typeof produceArtifacts>[0]) {
  running ??= produceArtifacts(opts).finally(() => { running = null; });
  return running;
}

/** In the Mac app: a pass soon after start, then every few minutes. Returns a stop function. */
export function startArtifactProducer(): () => void {
  if (!canMakeArtifacts()) return () => {};
  const first = setTimeout(() => void producePass(), 20_000);
  const every = setInterval(() => void producePass(), PASS_EVERY_MS);
  (window as { padsyncProduceArtifacts?: typeof producePass }).padsyncProduceArtifacts = producePass;
  return () => { clearTimeout(first); clearInterval(every); };
}
