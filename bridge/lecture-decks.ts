// A lecture is a writing unit. Its headings are independent of the approved IDs that
// keep the student's notebook sections, study records and ink attached on refresh.
import type { Composed } from "./compose.ts";
import type { PageUnit } from "./pages.ts";
import type { Concept } from "./pipeline.ts";
import { cutParts, headings } from "./parts.ts";
import { protectedSource } from "./source-library.ts";

export interface Lecture {
  layout: "flexible" | "fixed";
  pages: PageUnit[];
  topics: Concept[];
  part?: string;
  before?: string[];
  after?: string[];
}

export interface Reading extends Composed {
  title: string;
  topics: string[];
  flexible: boolean;
}

// Whole original decks fit the writer better than several independent fragments.
// Very long decks still split at topic boundaries. Review and worksheet limits are independent.
const DECK_IMAGES = 48;
const technical = /\b(?:matlab|octave|python|javascript|sql|programming|command reference|technical reference|syntax|api reference)\b/i;
const math = /\b(?:lin\s*alg|algebra|mathematics|maths?|calculus|geometry|probability|statistics|trigonometry|differential equations|number theory|linear systems)\b/i;
const deckName = /\b(?:slides?|lectures?|chapter|week|deck)\s*\d*\b/i;
const words = (name: string) => name.replace(/[_-]/g, " ");

export async function lectureDecks(course: string, concepts: Concept[], units: PageUnit[], titleOf: (u: PageUnit) => Promise<string | undefined>) {
  const sources = new Map<string, PageUnit[]>();
  for (const u of units) {
    if (u.visual !== "page" || u.kind !== "figure" || u.sourceClass !== "readable" || u.originalPage ||
        !u.image || !u.page || protectedSource(u.sourcePath) || /(^|\/)(text ?books?|books?|readings?)\//i.test(u.sourcePath)) continue;
    if (!sources.has(u.sourceId)) sources.set(u.sourceId, []);
    sources.get(u.sourceId)!.push(u);
  }
  const decks: Lecture[] = [];
  for (const slides of sources.values()) {
    const topics = concepts.filter(c => slides.some(p => p.concepts.includes(c.id)));
    if (!topics.length) continue;
    const pages = slides.sort((a,b) => a.page! - b.page!);
    const name = words(pages[0].sourceName);
    const titles = await Promise.all(pages.map(titleOf));
    const subject = [name, titles[0], ...topics.map(c => c.label)].join(" ");
    // A shared topic can mention a different lecture (for example, MATLAB applied to vectors).
    const header = [name, titles[0]].join(" ");
    const reference = technical.test(header) || (!math.test(header) && technical.test(subject));
    if (!reference && !deckName.test(name) && !math.test(subject) && !math.test(words(course))) continue;
    const layout = reference || !math.test(subject + " " + words(course)) ? "fixed" : "flexible";
    const sizes = cutParts(titles, DECK_IMAGES);
    let at = 0;
    for (const [i,size] of sizes.entries()) {
      const part = pages.slice(at, at+size);
      const own = headings(titles.slice(at, at+size), titles);
      const other = (ts: typeof titles) => headings(ts, titles).filter(h => !own.includes(h));
      decks.push({ layout, pages: part, topics: topics.filter(c => part.some(p => p.concepts.includes(c.id))),
        ...(sizes.length>1 ? { part: (i+1)+" of "+sizes.length, before: other(titles.slice(0,at)), after: other(titles.slice(at+size)) } : {}) });
      at += size;
    }
  }
  return decks;
}

export type LectureEntry = { id: string; title: string; topics: string[]; raw: unknown };

/** Only a supplied concept may be indexed. Never accept an arbitrary model-created notebook key. */
export function lectureEntries(deck: Lecture, raw: Record<string,unknown>): LectureEntry[] {
  const known = new Map(deck.topics.map(c => [c.id,c.label]));
  const keyed = deck.topics.filter(c => Object.hasOwn(raw,c.id)).map(c=>({id:c.id,title:c.label,topics:[c.id],raw:raw[c.id]}));
  if (deck.layout==="fixed") return keyed;
  const readings: LectureEntry[] = [];
  for (const [id,value] of Object.entries(raw)) {
    if (!/^R[1-9]\d*$/.test(id) || !value || typeof value!=="object") continue;
    const v = value as Record<string,unknown>;
    const title = typeof v.title==="string" ? v.title.replace(/\s+/g," ").trim().slice(0,200) : "";
    const topics = Array.isArray(v.concepts) ? [...new Set(v.concepts.filter((x): x is string => typeof x==="string" && known.has(x)))] : [];
    if (title && topics.length && Array.isArray(v.body)) readings.push({id,title,topics,raw:value});
  }
  // A writer that followed the old format still supplied valid concept-local writing.
  return readings.length ? readings : keyed;
}

/**
 * Consecutive readings can share an anchor. Prefer the less frequently used tag so a
 * broad parent stays available for later headings. When moving from one topic
 * to another, start the new pad at its first primary heading. An unavoidable return to a
 * topic goes on its original pad, never on an unrelated one.
 */
export function readingOrder(readings: Reading[]) {
  const grouped = new Map<string, Reading[]>();
  const frequency = new Map<string,number>();
  for (const r of readings) for (const id of r.topics) frequency.set(id,(frequency.get(id)??0)+1);
  let previous = "";
  for (const [i,r] of readings.entries()) {
    const unused = r.topics.filter(id=>!grouped.has(id)).sort((a,b)=>frequency.get(a)!-frequency.get(b)!);
    const continuing = r.topics.includes(previous);
    const reserve = continuing && r.topics[0] === previous && unused.length===1 && readings.slice(i+1).some(next=>
      next.topics.includes(unused[0]) && next.topics.every(id=>id===unused[0] || grouped.has(id)));
    const id = !r.flexible || (continuing && unused.includes(r.topics[0])) ? r.topics[0] : reserve ? previous : unused[0] ?? (continuing ? previous : r.topics[0]);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id)!.push(r);
    previous = id;
  }
  return grouped;
}

/** Collect the checked readings for display. Only the approved topics leave the bridge as pad IDs. */
export function withLectures(regular: Map<string,Composed>, readings: Reading[], byId: Map<string,PageUnit>) {
  if (!readings.length) return regular;
  const grouped = readingOrder(readings.filter(r => r.body.length || r.preview || r.prequestion || r.recall.length));
  const out = new Map<string,Composed>();
  const linked = new Map<string,{ title: string; owner: string }[]>();
  for (const [owner,parts] of grouped) {
    for (const r of parts) for (const id of r.topics) if (id!==owner) {
      if (!linked.has(id)) linked.set(id,[]);
      linked.get(id)!.push({title:r.title,owner});
    }
    const supplement = regular.get(owner);
    if (supplement) parts.push({...supplement,title:"",topics:[owner],flexible:false});
    const previews = parts.flatMap(p=>p.preview ? [p.preview] : []);
    const questions = parts.flatMap(p=>[...(p.prequestion?[p.prequestion]:[]),...p.guesses??[]]);
    const reports = parts.flatMap(p=>p.report?[p.report]:[]);
    out.set(owner, {
      concept: owner, readings: parts,
      body: parts.flatMap(p=>p.body), recall: parts.flatMap(p=>p.recall),
      problems: supplement?.problems ?? [], hints: supplement?.hints,
      ...(previews.length ? {preview: {text:previews.map(p=>p.text).join(" "),cite:[...new Set(previews.flatMap(p=>p.cite))]}} : {}),
      ...(questions.length ? {prequestion:questions[0],guesses:questions.slice(1)} : {}),
      ...(reports.length ? {report:{uncited:reports.flatMap(r=>r.uncited),rejected:reports.flatMap(r=>r.rejected),lacks:reports.flatMap(r=>r.lacks??[])}} : {}),
    });
  }
  for (const [id,w] of regular) if (!out.has(id)) out.set(id,w);
  for (const [id,coveredBy] of linked) {
    // A concept covered entirely alongside another one keeps its own pad for notes,
    // questions and book material, without printing the whole explanation twice.
    const w = out.get(id);
    if (w) {
      out.set(id, {...w,coveredBy});
      continue;
    }
    // A joint heading isn't itself evidence. Use only text tied to a slide
    // filed under this topic. Keep the complete explanation on its original pad.
    const joint = readings.filter(r=>r.topics.includes(id));
    const own = (cite: string[]) => byId.get(cite[0])?.concepts[0] === id;
    const statements = joint.flatMap(r=>r.body).filter(b=>
      b.t==="say" && !b.origin && !b.question && own(b.cite));
    const excerpt = statements.find(b=>b.t==="say" && /^#{1,6}\s/.test(b.text)) ?? statements[0];
    const check = joint.flatMap(r=>r.recall).find(q=>own(q.cite));
    if (check) for (const {owner} of coveredBy) {
      const full = out.get(owner);
      if (full) full.recall = full.recall.filter(q=>q!==check);
    }
    out.set(id, {concept:id,body:[],problems:[],recall:[],coveredBy,
      ...(excerpt?.t==="say" ? {sharedExcerpt:excerpt} : {}),
      ...(check ? {prequestion:check} : {})});
  }
  return out;
}
