import { promptsOf, scheduler } from "./cards";
import { blendMastery, dialogueMastery } from "./concept-context";
import type { CardEntity, CardStateEntity, CourseConcept, CourseData, StudyEntity } from "./types";

// Priority (plan §4.3): which concepts to study next.
//
//   importance(c) = what the course's files spend on c: past-year marks, problems, lecture time,
//                   passages and figures (bridge/pipeline.ts conceptStats), its sub-concepts included,
//                   each as a share of the most any concept gets
//   urgency(c)    = how soon the next exam or quiz that covers c is (a concept counts as covered by
//                   the assessments after the week it's taught): 1 on the day, ½ a week before
//   mastery(c)    = how much of it you'd recall now: the mean FSRS recall of its cards' prompts
//                   (one never answered counts 0), blended with the dialogues' verdict (satisfied,
//                   open gaps: lib/study.ts dialogueMastery); unknown with neither
//   priority(c)   = importance × urgency × (1 − mastery)
//
// Priority never hides anything: it orders the concepts and labels them.

// The study partner's view of one concept (study.md's Concept Context) shares these mastery rules.
export { getConceptContextSummary, conceptContextBlock, masteryFrom, statusOf, SOLID, type ConceptContextSummary } from "./concept-context";

const DAY = 86_400_000;

export interface ConceptPriority {
  id: string;
  label: string;
  importance: number;
  urgency: number;
  /** 0–1, or null when there are neither cards nor dialogues for it yet. */
  mastery: number | null;
  cards: number;
  /** Open questions and gaps from the dialogues. */
  open: number;
  priority: number;
  level: "high" | "medium" | "low";
  /** The next exam or quiz that covers it. */
  next?: { title: string; start: string; days: number };
}

const WEIGHTS = { pastYear: 0.35, problems: 0.25, lecture: 0.25, reading: 0.15 };

/** Each concept and everything under it. */
function subtree(concepts: CourseConcept[]) {
  const kids = new Map<string, string[]>();
  for (const c of concepts) if (c.parent) kids.set(c.parent, [...(kids.get(c.parent) ?? []), c.id]);
  const under = new Map<string, Set<string>>();
  const walk = (id: string, seen = new Set<string>()): Set<string> => {
    if (under.has(id)) return under.get(id)!;
    const all = new Set([id]);
    if (!seen.has(id)) {
      seen.add(id);
      for (const k of kids.get(id) ?? []) for (const x of walk(k, seen)) all.add(x);
    }
    under.set(id, all);
    return all;
  };
  for (const c of concepts) walk(c.id);
  return under;
}

export function importance(course: CourseData): Map<string, number> {
  const concepts = course.concepts ?? [];
  const stats = course.stats ?? {};
  const under = subtree(concepts);
  const raw = new Map(concepts.map((c) => {
    const sum = { pastYear: 0, problems: 0, lecture: 0, reading: 0 };
    for (const id of under.get(c.id) ?? []) {
      const s = stats[id];
      if (!s) continue;
      sum.pastYear += s.marks + 2 * s.pastYear;
      sum.problems += s.problems;
      sum.lecture += s.lecture;
      sum.reading += s.passages + s.figures;
    }
    return [c.id, sum] as const;
  }));
  const max = { pastYear: 0, problems: 0, lecture: 0, reading: 0 };
  for (const v of raw.values()) for (const k of Object.keys(max) as (keyof typeof max)[]) max[k] = Math.max(max[k], v[k]);
  // Only the signals the course has count (no past papers yet: the rest share the weight).
  const used = (Object.keys(max) as (keyof typeof max)[]).filter((k) => max[k] > 0);
  const total = used.reduce((n, k) => n + WEIGHTS[k], 0);
  return new Map([...raw].map(([id, v]) => [id, total ? used.reduce((n, k) => n + (WEIGHTS[k] / total) * (v[k] / max[k]), 0) : 0.5]));
}

/** The concept's first teaching day (its week's Monday), from its own week or an ancestor's. */
function taughtFrom(c: CourseConcept, course: CourseData) {
  const byId = new Map((course.concepts ?? []).map((x) => [x.id, x]));
  for (let x: CourseConcept | undefined = c, seen = new Set<string>(); x && !seen.has(x.id); x = x.parent ? byId.get(x.parent) : undefined) {
    seen.add(x.id);
    if (x.week !== undefined) {
      const from = course.weeks?.find((w) => w.n === x!.week)?.from;
      return from ? Date.parse(`${from}T00:00:00`) : null;
    }
  }
  return null;
}

export function urgency(c: CourseConcept, course: CourseData, now: number): { urgency: number; next?: ConceptPriority["next"] } {
  const from = taughtFrom(c, course);
  const today = new Date(now).setHours(0, 0, 0, 0);
  const next = (course.assessments ?? [])
    .filter((a) => a.kind === "exam" || a.kind === "quiz")
    .map((a) => ({ a, at: Date.parse(a.start.length === 10 ? `${a.start}T00:00:00` : a.start) }))
    .filter(({ at }) => Number.isFinite(at) && at >= today && (from === null || from < at))
    .sort((x, y) => x.at - y.at)[0];
  if (!next) return { urgency: 0.1 };
  const days = Math.max(0, Math.round((new Date(next.at).setHours(0, 0, 0, 0) - today) / DAY));
  return { urgency: 1 / (1 + days / 7), next: { title: next.a.title, start: next.a.start, days } };
}

/** Recall now of each concept's cards (its sub-concepts' too): mean over every prompt. */
export async function mastery(course: CourseData, cards: CardEntity[], states: Map<string, CardStateEntity>, now: number): Promise<Map<string, { mastery: number; cards: number }>> {
  const s = await scheduler();
  const curve = (s as unknown as { model: { forgettingCurve(m: unknown, days: number): number } }).model.forgettingCurve;
  const recall = new Map<string, number[]>();
  const count = new Map<string, number>();
  // Each card's live states, found once (in the states' order), not by scanning them all per card.
  const byCard = new Map<string, CardStateEntity[]>();
  for (const st of states.values()) {
    if (st.deleted) continue;
    let list = byCard.get(st.parentId);
    if (!list) byCard.set(st.parentId, (list = []));
    list.push(st);
  }
  for (const card of cards) {
    const c = card.data.concept;
    if (!c || card.data.suspended) continue;
    count.set(c, (count.get(c) ?? 0) + 1);
    const prompts = byCard.get(card.id) ?? [];
    const n = promptsOf(card.data).length;
    const rs = prompts.map((st) => {
      const days = Math.max(0, (now - st.data.lastAt) / DAY);
      const r = curve(st.data.fsrs, days);
      return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
    });
    while (rs.length < n) rs.push(0);
    let bucket = recall.get(c);
    if (!bucket) recall.set(c, (bucket = []));
    for (const r of rs) bucket.push(r);
  }
  const under = subtree(course.concepts ?? []);
  const out = new Map<string, { mastery: number; cards: number }>();
  for (const c of course.concepts ?? []) {
    const rs = [...(under.get(c.id) ?? [])].flatMap((id) => recall.get(id) ?? []);
    const n = [...(under.get(c.id) ?? [])].reduce((k, id) => k + (count.get(id) ?? 0), 0);
    if (rs.length) out.set(c.id, { mastery: rs.reduce((a, b) => a + b, 0) / rs.length, cards: n });
  }
  return out;
}

/** Every concept with its priority, highest first; the top quarter is high, the next third medium. */
export async function priorities(course: CourseData, cards: CardEntity[], states: Map<string, CardStateEntity>, now = Date.now(), study: StudyEntity[] = []): Promise<ConceptPriority[]> {
  const imp = importance(course);
  const mas = await mastery(course, cards, states, now);
  const talk = new Map(study.map((r) => [r.data.concept, r.data]));
  const list = (course.concepts ?? []).map((c): ConceptPriority => {
    const u = urgency(c, course, now);
    const m = mas.get(c.id);
    const d = talk.get(c.id);
    const said = dialogueMastery(d);
    // Cards say what you recall; the dialogues, whether you could explain it.
    const both = blendMastery(m?.mastery, said);
    const importanceOf = imp.get(c.id) ?? 0;
    return {
      id: c.id, label: c.label, importance: importanceOf, urgency: u.urgency, next: u.next,
      mastery: both ?? null, cards: m?.cards ?? 0,
      open: d ? d.questions.filter((q) => !q.closedAt).length + d.gaps.filter((g) => !g.closedAt).length : 0,
      priority: importanceOf * u.urgency * (1 - (both ?? 0)), level: "low",
    };
  });
  list.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const ranked = list.filter((p) => p.priority > 0);
  ranked.forEach((p, i) => (p.level = i < Math.ceil(ranked.length / 4) ? "high" : i < Math.ceil((ranked.length * 7) / 12) ? "medium" : "low"));
  return list;
}
