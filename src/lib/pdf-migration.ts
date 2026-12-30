import { db } from "./db";
import { pdfSections, slideFrame } from "./pdf-meta";
import { movedBy, onLeftHalf, slideChange } from "./slide-layout";
import { logEvent, putEntities } from "./store";
import type { Entity, SectionData, SectionEntity, StrokeData } from "./types";

// A revised PDF for an annotated notebook (FT-034). Its pages are matched to the old ones by their
// text, in order (a lecturer inserting slides shifts the rest; they still match). A page matched
// with confidence keeps its section — and with it every stroke, note and picture on it — and only
// its PDF page changes. A rewritten page, or one whose match is unsure, isn't guessed at: its
// section waits, hidden, in the notebook's placement tray with the likely pages, until you place
// its ink or keep it as a page of its own. A page with nothing on it that no longer matches goes.

export const MATCHED = 0.85;
export const AMBIGUOUS = 0.35;

export interface PageText { text: string }
export interface PageMatch {
  /** The old page (1-based). */
  oldPage: number;
  status: "matched" | "ambiguous" | "unmatched";
  /** The new page it's matched to (1-based). */
  newPage?: number;
  confidence: number;
  /** The likeliest new pages, best first (for placing an unsure one). */
  candidates: number[];
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function shingles(t: string, k = 3): Set<string> {
  const w = norm(t).split(" ").filter(Boolean);
  if (w.length < k) return new Set(w.length ? [w.join(" ")] : []);
  const out = new Set<string>();
  for (let i = 0; i + k <= w.length; i++) out.add(w.slice(i, i + k).join(" "));
  return out;
}
function similarity(a: string, b: string, sa: Set<string>, sb: Set<string>): number {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return 0; // an image-only page can't be matched by text: never guessed
  if (na === nb) return 1;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  // Three-word runs catch reordering; shared words catch a slide edited in places (inserted words
  // break runs). The better of the two: an edited slide lands in the unsure band, not unmatched.
  const wa = new Set(na.split(" ")), wb = new Set(nb.split(" "));
  let shared = 0;
  for (const x of wa) if (wb.has(x)) shared++;
  return Math.max(union ? inter / union : 0, (2 * shared) / (wa.size + wb.size));
}

/** Matches each old page to a new one: by text, kept in order (an alignment, not best-per-page). */
export function matchPdfPages(oldPages: PageText[], newPages: PageText[]): PageMatch[] {
  const so = oldPages.map((p) => shingles(p.text)), sn = newPages.map((p) => shingles(p.text));
  const S = oldPages.map((o, i) => newPages.map((n, j) => similarity(o.text, n.text, so[i], sn[j])));
  // Order-preserving alignment maximising the summed similarity of pairs above AMBIGUOUS.
  const n = oldPages.length, m = newPages.length;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    const s = S[i - 1][j - 1];
    dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1], s >= AMBIGUOUS ? dp[i - 1][j - 1] + s : -Infinity);
  }
  const pair = new Map<number, number>();
  for (let i = n, j = m; i > 0 && j > 0;) {
    const s = S[i - 1][j - 1];
    if (s >= AMBIGUOUS && dp[i][j] === dp[i - 1][j - 1] + s) { pair.set(i - 1, j - 1); i--; j--; }
    else if (dp[i][j] === dp[i - 1][j]) i--;
    else j--;
  }
  return oldPages.map((_, i) => {
    const ranked = S[i].map((s, j) => [s, j] as const).filter(([s]) => s >= AMBIGUOUS).sort((a, b) => b[0] - a[0]);
    const candidates = ranked.slice(0, 3).map(([, j]) => j + 1);
    const j = pair.get(i);
    if (j === undefined) return { oldPage: i + 1, status: ranked.length ? "ambiguous" : "unmatched", confidence: ranked[0]?.[0] ?? 0, candidates };
    const s = S[i][j];
    // A tie with another new page is unsure too, however close the text.
    const tied = ranked.some(([t, k]) => k !== j && t >= s - 0.02);
    return s >= MATCHED && !tied
      ? { oldPage: i + 1, status: "matched", newPage: j + 1, confidence: s, candidates }
      : { oldPage: i + 1, status: "ambiguous", confidence: s, candidates: candidates.includes(j + 1) ? candidates : [j + 1, ...candidates].slice(0, 3) };
  });
}

export interface PdfRevisionPlan {
  notebookId: string;
  oldDocumentId: string;
  newDocumentId: string;
  name: string;
  matches: (PageMatch & { sectionId: string; annotations: number })[];
  /** New pages no old page matched: become new sections. */
  added: number[];
  /** The rows to write, computed without writing. */
  writes: Entity[];
}

const INK = ["stroke", "textbox", "image"] as const;
const annotationCount = (sectionId: string) => db.entities.where("[parentId+kind+deleted]").anyOf(INK.map((k) => [sectionId, k, 0])).count();

/** What replacing the notebook's PDF with the revised one would do, read only. */
export async function planPdfRevision(notebookId: string, newDocumentId: string, name: string, newPages: { width: number; height: number; text: string }[], now = Date.now()): Promise<PdfRevisionPlan> {
  const all = ((await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).toArray()) as SectionEntity[]).filter((s) => !s.deleted && !s.data.migrationPending).sort((a, b) => a.data.order - b.data.order);
  const pdfPages = all.filter((s) => s.data.pdf);
  const oldDocumentId = pdfPages[0]?.data.pdf!.documentId ?? "";
  const oldOnes = pdfPages.filter((s) => s.data.pdf!.documentId === oldDocumentId).sort((a, b) => a.data.pdf!.page - b.data.pdf!.page);
  const margin = oldOnes[0]?.data.margin?.width;
  // New slides go where the first one is, on its paper.
  const first = oldOnes[0]?.data;
  const fresh = pdfSections(newDocumentId, name, newPages, margin, first && { half: onLeftHalf(first), paper: first.template });
  const matches = matchPdfPages(oldOnes.map((s) => ({ text: s.data.pdf!.text ?? "" })), newPages);
  const byNew = new Map(matches.filter((m) => m.status === "matched").map((m) => [m.newPage!, oldOnes[m.oldPage - 1]]));

  // The new order: each new page (its matched section, or a new one), your own sections after the
  // page they followed, then the rest.
  const followers = new Map<string, SectionEntity[]>();
  const top: SectionEntity[] = [];
  let anchor: string | null = null;
  for (const s of all) {
    if (s.data.pdf?.documentId === oldDocumentId) anchor = s.id;
    else if (anchor) followers.set(anchor, [...(followers.get(anchor) ?? []), s]);
    else top.push(s);
  }
  const ordered: SectionEntity[] = [...top];
  const added: number[] = [];
  fresh.forEach((f, j) => {
    const old = byNew.get(j + 1);
    if (old) {
      // Same section, so every stroke, note and picture stays with it; only its PDF page is new.
      // Its slide stays the size it was, under its ink.
      const half = onLeftHalf(old.data), at = slideFrame(newPages[j].width, newPages[j].height, half), shift = old.data.pdf!.notesShift;
      const pdf = old.data.margin ? f.pdf : { ...f.pdf!, height: at.height, width: half ? at.width : undefined, ...(shift ? { notesShift: shift } : {}) };
      ordered.push({ ...old, data: { ...old.data, pdf, ...(f.title ? { title: f.title } : {}) } });
      ordered.push(...(followers.get(old.id) ?? []));
    } else {
      ordered.push({ id: `${newDocumentId}-p${j + 1}`, kind: "section", notebookId, parentId: "", hlc: "", deleted: 0, dirty: 1, data: { ...f, order: 0, createdAt: now } as SectionData });
      added.push(j + 1);
    }
  });
  const writes: Entity[] = [];
  const out: PdfRevisionPlan["matches"] = [];
  for (const m of matches) {
    const s = oldOnes[m.oldPage - 1];
    const annotations = await annotationCount(s.id);
    out.push({ ...m, sectionId: s.id, annotations });
    if (m.status === "matched") continue;
    // Not matched with confidence: its ink waits to be placed; with nothing on it, it goes.
    if (annotations) writes.push({ ...s, data: { ...s.data, migrationPending: { fromPage: m.oldPage, candidates: m.candidates, revisedDocumentId: newDocumentId, at: now } } });
    else writes.push({ ...s, deleted: 1 });
    ordered.push(...(followers.get(s.id) ?? []));
  }
  ordered.forEach((s, i) => {
    const before = all.find((x) => x.id === s.id);
    const next = { ...s, data: { ...s.data, order: i + 1 } };
    if (!before || JSON.stringify(before.data) !== JSON.stringify(next.data)) writes.push(next);
  });
  return { notebookId, oldDocumentId, newDocumentId, name, matches: out, added, writes };
}

/** Writes the plan. */
export async function applyPdfRevision(plan: PdfRevisionPlan) {
  await putEntities(plan.writes);
  await logEvent(plan.notebookId, null, "pdf_revision", { from: plan.oldDocumentId, to: plan.newDocumentId, matched: plan.matches.filter((m) => m.status === "matched").length, staged: plan.matches.filter((m) => m.status !== "matched" && m.annotations).length, added: plan.added.length });
}

/** The sections waiting with ink from a replaced PDF page, by the old page. */
export async function stagedSections(notebookId: string): Promise<SectionEntity[]> {
  return ((await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).toArray()) as SectionEntity[])
    .filter((s) => !s.deleted && s.data.migrationPending)
    .sort((a, b) => a.data.migrationPending!.fromPage - b.data.migrationPending!.fromPage);
}

/** Moves a staged section's ink, notes and pictures onto `targetSectionId`, as they were (or as they'd be with
 *  the slide as big as it is there), and lets the staged section go. */
export async function placeStagedAnnotations(stagedSectionId: string, targetSectionId: string) {
  const rows = await db.entities.where("[parentId+kind+deleted]").anyOf(INK.map((k) => [stagedSectionId, k, 0])).toArray();
  const [staged, target] = (await db.entities.bulkGet([stagedSectionId, targetSectionId])) as (SectionEntity | undefined)[];
  const moves = staged && target?.data.pdf ? slideChange(staged.data, rows, onLeftHalf(target.data))?.moves : undefined;
  const placed = (r: Entity): Entity => { const move = moves?.get(r.id); return { ...r, parentId: targetSectionId, ...(move ? { data: movedBy(r.kind, r.data as StrokeData, move) } : {}) }; };
  await putEntities([...rows.map(placed), ...(staged ? [{ ...staged, deleted: 1 as const }] : [])]);
  return rows.length;
}

/** Keeps a staged section as a page of its own: back in the notebook, its old PDF page under its ink. */
export async function keepStagedSection(stagedSectionId: string) {
  const s = (await db.entities.get(stagedSectionId)) as SectionEntity | undefined;
  if (!s) return;
  const { migrationPending: _m, ...data } = s.data;
  void _m;
  await putEntities([{ ...s, data }]);
}
