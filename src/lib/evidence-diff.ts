import { nanoid } from "nanoid";
import { overlap, words, type ChangedPassage } from "../../bridge/evidence";
import { db } from "./db";
import { courseNotebooks } from "./sources";
import { putEntities } from "./store";
import type { FolderEntity, SectionEntity, StudyData, TextBoxEntity } from "./types";

// When a source's passage changes (bridge/evidence.ts), the claims in your notes resting on it
// (FT-030): your text boxes on that concept's pages, and your study summaries, matched to the
// passage by concept or source and by the words they share. Each becomes a review flag with both
// versions side by side. Your wording is never changed: a flag is only marked reviewed or
// dismissed, and stays readable after you edit the note.

export interface EvidenceReviewFlag {
  id: string;
  sourceId: string;
  concept?: string;
  targetKind: "textbox" | "section" | "study";
  targetId: string;
  /** The section the note sits on (a text box's page), to show the flag beside it. */
  sectionId?: string;
  /** The sentence of your note that rests on the passage, verbatim. */
  affectedClaim: string;
  oldPassage: string;
  newPassage: string;
  oldCite: string;
  newCite: string;
  summary: string;
  status: "open" | "reviewed" | "dismissed";
  createdAt: number;
}

export interface Note {
  kind: EvidenceReviewFlag["targetKind"];
  id: string;
  text: string;
  sectionId?: string;
  concepts: string[];
  sourceIds: string[];
}

/** A change only in spacing, case or punctuation isn't a change of what the source says. */
export const substantive = (c: ChangedPassage) => words(c.oldQuote).join(" ") !== words(c.newQuote).join(" ");

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => words(s).length >= 3);

/** Words that say something: not "the", "is", "a"… */
const STOP = new Set("a an the is are was were be been of to in on for and or with by as at it its this that these those if then so we our you your".split(" "));
const content = (s: string) => new Set(words(s).filter((w) => !STOP.has(w) && w.length > 1));

/**
 * The flags for `changes` in `notes`: a note on the passage's concept or citing its source, whose
 * sentence shares at least three content words with the old passage (the claim resting on it).
 */
export function traceChangedEvidence(changes: ChangedPassage[], notes: Note[], now = Date.now()): EvidenceReviewFlag[] {
  const out: EvidenceReviewFlag[] = [];
  for (const c of changes.filter(substantive)) {
    const old = content(c.oldQuote);
    for (const n of notes) {
      if (!(c.concept && n.concepts.includes(c.concept)) && !n.sourceIds.includes(c.sourceId)) continue;
      let best = "", shared = 0;
      for (const s of sentences(n.text)) {
        const k = [...content(s)].filter((w) => old.has(w)).length;
        if (k > shared || (k === shared && overlap(s, c.oldQuote) > overlap(best, c.oldQuote))) { best = s; shared = k; }
      }
      if (shared < 3) continue;
      out.push({
        id: nanoid(), sourceId: c.sourceId, ...(c.concept ? { concept: c.concept } : {}), targetKind: n.kind, targetId: n.id,
        ...(n.sectionId ? { sectionId: n.sectionId } : {}), affectedClaim: best,
        oldPassage: c.oldQuote, newPassage: c.newQuote, oldCite: c.oldCite, newCite: c.newCite,
        summary: describe(c.oldQuote, c.newQuote), status: "open", createdAt: now,
      });
    }
  }
  return out;
}

/** "Now also: finite; no longer: countable" — the words that came and went, briefly. */
function describe(before: string, after: string) {
  const a = content(before), b = content(after);
  const added = [...b].filter((w) => !a.has(w)).slice(0, 6), gone = [...a].filter((w) => !b.has(w)).slice(0, 6);
  return [added.length ? `now also: ${added.join(", ")}` : "", gone.length ? `no longer: ${gone.join(", ")}` : ""].filter(Boolean).join("; ") || "reworded";
}

/** Word-level diff for the side-by-side view: each word of both versions, kept, removed or added. */
export function wordDiff(before: string, after: string): { text: string; op: "same" | "removed" | "added" }[] {
  const a = before.split(/(\s+)/).filter(Boolean), b = after.split(/(\s+)/).filter(Boolean);
  const key = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const n = a.length, m = b.length;
  // Longest common subsequence over words (pages are short; the table stays small).
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = key(a[i]) === key(b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: { text: string; op: "same" | "removed" | "added" }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (key(a[i]) === key(b[j])) { out.push({ text: b[j], op: "same" }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ text: a[i++], op: "removed" });
    else out.push({ text: b[j++], op: "added" });
  }
  while (i < n) out.push({ text: a[i++], op: "removed" });
  while (j < m) out.push({ text: b[j++], op: "added" });
  return out;
}

/** Your notes in a course: text boxes on its pages (with the page's concept and sources) and study summaries. */
export async function courseNotes(courseId: string): Promise<Note[]> {
  const notes: Note[] = [];
  for (const nb of await courseNotebooks(courseId)) {
    const sections = new Map(((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]).filter((s) => !s.deleted).map((s) => [s.id, s]));
    for (const t of (await db.entities.where("[notebookId+kind]").equals([nb.id, "textbox"]).toArray()) as TextBoxEntity[]) {
      const s = sections.get(t.parentId);
      if (t.deleted || !s || !t.data.text.trim()) continue;
      notes.push({ kind: "textbox", id: t.id, text: t.data.text, sectionId: s.id, concepts: s.data.html?.concept ? [s.data.html.concept] : [], sourceIds: (s.data.sources ?? []).map((x) => x.attachmentId) });
    }
  }
  for (const st of await db.entities.where("[notebookId+kind]").equals([courseId, "study"]).toArray()) {
    const d = st.data as StudyData;
    const text = [d.summary, d.interpretation].filter(Boolean).join("\n");
    if (!st.deleted && text) notes.push({ kind: "study", id: st.id, text, concepts: [d.concept], sourceIds: [] });
  }
  return notes;
}

/** The flags kept on the course (newest last), at most this many. */
export const MAX_FLAGS = 200;

/** Adds flags to the course, skipping ones it already has for the same note and passage. */
export async function recordFlags(courseId: string, flags: EvidenceReviewFlag[]) {
  if (!flags.length) return 0;
  const f = (await db.entities.get(courseId)) as FolderEntity | undefined;
  if (!f?.data.course) return 0;
  const have = f.data.course.evidence ?? [];
  const seen = new Set(have.map((x) => `${x.targetId}|${x.oldPassage}|${x.newPassage}`));
  const fresh = flags.filter((x) => !seen.has(`${x.targetId}|${x.oldPassage}|${x.newPassage}`));
  if (!fresh.length) return 0;
  await putEntities([{ ...f, data: { ...f.data, course: { ...f.data.course, evidence: [...have, ...fresh].slice(-MAX_FLAGS) } } }]);
  return fresh.length;
}

/** Marks a flag reviewed or dismissed. The note itself is never touched. */
export async function setFlagStatus(courseId: string, flagId: string, status: EvidenceReviewFlag["status"]) {
  const f = (await db.entities.get(courseId)) as FolderEntity | undefined;
  const list = f?.data.course?.evidence;
  if (!f || !list) return;
  await putEntities([{ ...f, data: { ...f.data, course: { ...f.data.course!, evidence: list.map((x) => (x.id === flagId ? { ...x, status } : x)) } } }]);
}
