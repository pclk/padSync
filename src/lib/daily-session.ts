import { buildQueue, countIntroducedToday } from "./cards";
import { SOLID, blendMastery, dialogueMastery } from "./concept-context";
import { importance, urgency } from "./priority";
import { getMeta, setMeta, db } from "./db";
import { dueFollowUps } from "./follow-ups";
import { archivedFolders } from "./library";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import type { CardEntity, CardStateEntity, FolderEntity, SectionEntity, StudyEntity } from "./types";

// Today's study session (FT-040): what to do, in order, from what each course's history says —
// delayed checks on corrected misconceptions first (they slip), then a diagnostic for the most
// pressing concept that keeps going wrong, then due cards, then the concept with the most open
// gaps, then practice in a new setting for concepts that are solid, then exam preparation when an
// assessment is within two weeks. Worked out here, without the Mac, so it opens at once and
// offline, from the study records and cards only (no stored state of its own). Done and skipped
// are kept for the day.
//
//   diagnostic (at most 1 a day): the highest-priority concept (priority.ts: importance × urgency ×
//     (1 − mastery)) under 0.65 mastery with 2+ open gaps, not diagnosed in the last 7 days
//   practice (at most 2 a day, 1 when more than 30 cards are due): the highest-priority concepts
//     with mastery ≥ 0.65 or the AI satisfied, whose record is over 4 days old or that have no
//     follow-up check due; with an exam within 14 days, exam-style
// Mastery is card recall (`recall`, priority.ts mastery, worked out by the caller) blended with the
// dialogues (concept-context.ts). Ties go by course id, then concept id (code units).

export type DailyActivityKind = "cards" | "follow-up" | "recite-gap" | "diagnostic" | "practice" | "exam-prep" | "onboarding";
export interface DailyActivity {
  id: string;
  kind: DailyActivityKind;
  courseId: string;
  courseCode: string;
  conceptId?: string;
  /** A practice activity with an exam within 14 days: unlabeled, cross-concept, past-paper style. */
  examMode?: boolean;
  title: string;
  reason: string;
  estimatedMinutes: number;
  target: { route: string; notebookId?: string; sectionId?: string; checkId?: string };
  status: "pending" | "active" | "done" | "skipped";
  completedAt?: number;
}
export interface DailySessionPlan { dateKey: string; createdAt: number; activities: DailyActivity[] }

export const dateKey = (now: number) => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const key = (dk: string) => `daily-session:${dk}`;
const DAY = 86_400_000;

/** What the plan is worked out from: each course with its notebooks (and their concept pages) and study records. */
export interface DailyInputs {
  courses: FolderEntity[];
  notebooks: Record<string, { id: string }[]>;
  study: Record<string, StudyEntity[]>;
  /** Per notebook, its live sections that are a concept's page, in id order. */
  conceptSections: Record<string, { id: string; concept: string }[]>;
  cards: CardEntity[];
  states: Map<string, CardStateEntity>;
  /** Per course, each concept's card recall now (priority.ts mastery); none: dialogues only. */
  recall?: Record<string, Record<string, number>>;
}

const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

export const DIAGNOSTIC_COOLDOWN_MS = 7 * DAY;
export const PRACTICE_STALE_MS = 4 * DAY;
export const HEAVY_DUE_CARDS = 30;
const codeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const pct = (m: number | null) => (m === null ? "not yet measured" : `mastery ${Math.round(m * 100)}%`);

interface Candidate { courseId: string; code: string; concept: string; priority: number; mastery: number | null; open: number; exam: boolean }

/** The day's activities, in order (pure; ported in ios/Packages/PadModel/Sources/PadModel/Today.swift). */
export function planActivities(input: DailyInputs, now: number, newPerDay = 20): DailyActivity[] {
  const courses = byId(input.courses.filter((f) => !f.deleted && f.data.course));
  const followUps: DailyActivity[] = [], due: DailyActivity[] = [], gaps: DailyActivity[] = [], exams: DailyActivity[] = [];
  const diagnosable: Candidate[] = [], practicable: Candidate[] = [];
  // The gap concept of each course, held until the diagnostic is chosen (it mustn't be the same one).
  const gapLists: { course: FolderEntity; code: string; nbs: { id: string }[]; open: { concept: string; open: number; reopened: boolean }[] }[] = [];
  let dueCards = 0;
  const introduced = countIntroducedToday(input.states.values(), now);
  for (const course of courses) {
    const code = course.data.course!.code;
    const nbs = byId(input.notebooks[course.id] ?? []);
    const ids = new Set([course.id, ...nbs.map((n) => n.id)]);
    const study = byId((input.study[course.id] ?? []).filter((r) => !r.deleted));
    const dueChecks = dueFollowUps(study, now);
    for (const { concept, check } of dueChecks) {
      followUps.push({ id: `fu:${check.id}`, kind: "follow-up", courseId: course.id, courseCode: code, conceptId: concept, title: `${code} · Check on ${concept}`, reason: `Misconception check due (${Math.max(1, Math.round((now - check.correctedAt) / DAY))} days since corrected)`, estimatedMinutes: 10,
        target: check.notebookId ? { route: `/notebook?id=${check.notebookId}#section-${check.sectionId}`, notebookId: check.notebookId, sectionId: check.sectionId, checkId: check.id } : { route: `/sources?course=${course.id}`, checkId: check.id }, status: "pending" });
    }
    const { counts } = buildQueue(input.cards.filter((c) => !c.deleted && ids.has(c.notebookId)), input.states, now, newPerDay, introduced);
    dueCards += counts.due;
    const n = counts.due + counts.fresh;
    if (n) due.push({ id: `cards:${course.id}`, kind: "cards", courseId: course.id, courseCode: code, title: `${code} · Review cards`, reason: `${counts.due} due${counts.fresh ? `, ${counts.fresh} new` : ""}`, estimatedMinutes: Math.min(15, Math.max(3, Math.ceil(n * 0.5))), target: { route: "/cards" }, status: "pending" });
    const open = study.map((r) => ({ concept: r.data.concept, open: r.data.gaps.filter((g) => !g.closedAt).length, reopened: !!r.data.reopened })).filter((x) => x.open || x.reopened).sort((a, b) => b.open - a.open);
    gapLists.push({ course, code, nbs, open });
    const soon = (course.data.course!.assessments ?? []).map((a) => ({ ...a, at: Date.parse(String(a.start)) })).filter((a) => a.at > now && a.at - now <= 14 * DAY).sort((a, b) => a.at - b.at)[0];
    if (soon) exams.push({ id: `exam:${course.id}:${soon.key}`, kind: "exam-prep", courseId: course.id, courseCode: code, title: `${code} · Prepare for ${soon.title}`, reason: `${soon.title} in ${Math.ceil((soon.at - now) / DAY)} days`, estimatedMinutes: 25, target: { route: `/sources?course=${course.id}` }, status: "pending" });
    // Diagnostic and practice candidates: the course's concepts, by priority.
    const concepts = course.data.course!.concepts ?? [];
    if (!concepts.length) continue;
    const imp = importance(course.data.course!);
    const records = new Map<string, StudyEntity["data"]>();
    for (const r of study) records.set(r.data.concept, r.data);
    const recall = input.recall?.[course.id] ?? {};
    const checkDue = new Set(dueChecks.map((d) => d.concept));
    for (const c of concepts) {
      const d = records.get(c.id);
      const mastery = blendMastery(Object.hasOwn(recall, c.id) ? recall[c.id] : null, dialogueMastery(d));
      const priority = (imp.get(c.id) ?? 0) * urgency(c, course.data.course!, now).urgency * (1 - (mastery ?? 0));
      const openGaps = d ? d.gaps.filter((g) => !g.closedAt).length : 0;
      const cand: Candidate = { courseId: course.id, code, concept: c.id, priority, mastery, open: openGaps, exam: !!soon };
      const diagnosedLately = (d?.diagnostics ?? []).some((x) => now - x.at < DIAGNOSTIC_COOLDOWN_MS);
      if ((mastery === null || mastery < SOLID) && openGaps >= 2 && !diagnosedLately) diagnosable.push(cand);
      const ready = (mastery !== null && mastery >= SOLID) || d?.satisfied?.ai === true;
      const settled = !d || now - d.updatedAt > PRACTICE_STALE_MS || !checkDue.has(c.id);
      if (ready && settled) practicable.push(cand);
    }
  }
  const rank = (a: Candidate, b: Candidate) => b.priority - a.priority || codeUnits(a.courseId, b.courseId) || codeUnits(a.concept, b.concept);
  const diag = [...diagnosable].sort(rank)[0];
  const diagnostics: DailyActivity[] = diag ? [{ id: `diag:${diag.courseId}:${diag.concept}`, kind: "diagnostic", courseId: diag.courseId, courseCode: diag.code, conceptId: diag.concept, title: `${diag.code} · Diagnose ${diag.concept}`, reason: `${diag.open} open gaps, ${pct(diag.mastery)}: find the one underneath`, estimatedMinutes: 10,
    target: { route: `/sources?course=${diag.courseId}&tool=diagnostic&concept=${encodeURIComponent(diag.concept)}` }, status: "pending" }] : [];
  const taken = new Set<string>();
  if (diag) taken.add(`${diag.courseId}|${diag.concept}`);
  for (const { course, code, nbs, open } of gapLists) {
    const top = open.find((x) => !taken.has(`${course.id}|${x.concept}`));
    if (!top) continue;
    taken.add(`${course.id}|${top.concept}`);
    let ref: { notebookId: string; sectionId: string } | undefined;
    for (const nb of nbs) {
      const s = (input.conceptSections[nb.id] ?? []).find((x) => x.concept === top.concept);
      if (s) { ref = { notebookId: nb.id, sectionId: s.id }; break; }
    }
    gaps.push({ id: `gap:${course.id}:${top.concept}`, kind: "recite-gap", courseId: course.id, courseCode: code, conceptId: top.concept, title: `${code} · Work on ${top.concept}`, reason: top.reopened && !top.open ? "New material since you studied it" : `${top.open} open gap${top.open === 1 ? "" : "s"}`, estimatedMinutes: 15,
      target: ref ? { route: `/notebook?id=${ref.notebookId}#section-${ref.sectionId}`, ...ref } : { route: `/sources?course=${course.id}` }, status: "pending" });
  }
  const practiceMax = dueCards > HEAVY_DUE_CARDS ? 1 : 2;
  const practice: DailyActivity[] = [...practicable].sort(rank).filter((c) => !taken.has(`${c.courseId}|${c.concept}`)).slice(0, practiceMax).map((c) => ({
    id: `practice:${c.courseId}:${c.concept}`, kind: "practice", courseId: c.courseId, courseCode: c.code, conceptId: c.concept, ...(c.exam ? { examMode: true } : {}),
    title: `${c.code} · Practise ${c.concept}`, reason: `${c.mastery !== null && c.mastery >= SOLID ? `Solid (${Math.round(c.mastery * 100)}%)` : "You explained it"}: try it somewhere new${c.exam ? ", exam style" : ""}`, estimatedMinutes: 15,
    target: { route: `/sources?course=${c.courseId}&tool=practice&concept=${encodeURIComponent(c.concept)}${c.exam ? "&exam=1" : ""}` }, status: "pending" as const,
  }));
  const activities = [...followUps, ...diagnostics, ...due, ...gaps, ...practice, ...exams];
  if (activities.length) return activities;
  return [{ id: "onboarding", kind: "onboarding", courseId: courses[0]?.id ?? "", courseCode: courses[0]?.data.course?.code ?? "", title: courses.length ? "Scan your course folder and make this week's Overview" : "Make a course: a folder of its files", reason: "Nothing to review yet", estimatedMinutes: 10, target: { route: courses[0] ? `/sources?course=${courses[0].id}` : "/" }, status: "pending" }];
}

/** Today's plan: the activities with what's already been done or skipped today kept (pure). */
export function mergePlan(activities: DailyActivity[], saved: DailySessionPlan | undefined, now: number): DailySessionPlan {
  const was = new Map((saved?.activities ?? []).map((a) => [a.id, a]));
  const plan: DailySessionPlan = { dateKey: dateKey(now), createdAt: saved?.createdAt ?? now, activities: activities.map((a) => { const w = was.get(a.id); return w ? { ...a, status: w.status, ...(w.completedAt ? { completedAt: w.completedAt } : {}) } : a; }) };
  // Finished earlier today but no longer due (all cards done): still listed, as done.
  for (const w of was.values()) if (!plan.activities.some((a) => a.id === w.id) && (w.status === "done" || w.status === "skipped")) plan.activities.push(w);
  return plan;
}

export async function buildDailySession(now = Date.now(), o: { newPerDay?: number } = {}): Promise<DailySessionPlan> {
  const folders = ((await db.entities.where("kind").equals("folder").toArray()) as FolderEntity[]).filter((f) => !f.deleted);
  // An archived course is over: nothing from it is suggested.
  const archived = archivedFolders(new Map(folders.map((f) => [f.id, f])));
  const courses = folders.filter((f) => f.data.course && !archived.has(f.id));
  const cards = ((await db.entities.where("kind").equals("card").toArray()) as CardEntity[]).filter((c) => !c.deleted);
  const states = new Map(((await db.entities.where("kind").equals("cardstate").toArray()) as CardStateEntity[]).filter((s) => !s.deleted).map((s) => [s.id, s]));
  const input: DailyInputs = { courses, notebooks: {}, study: {}, conceptSections: {}, cards, states, recall: {} };
  const { mastery } = await import("./priority");
  for (const course of courses) {
    const nbs = await courseNotebooks(course.id);
    input.notebooks[course.id] = nbs;
    // Each concept's card recall now, for the diagnostic and practice slots.
    if (course.data.course?.concepts?.length) {
      const ids = new Set([course.id, ...nbs.map((n) => n.id)]);
      const m = await mastery(course.data.course, cards.filter((c) => ids.has(c.notebookId)), states, now).catch(() => new Map<string, { mastery: number }>());
      input.recall![course.id] = Object.fromEntries([...m].map(([id, v]) => [id, v.mastery]));
    }
    input.study[course.id] = await courseStudy(course.id);
    for (const nb of nbs) {
      input.conceptSections[nb.id] = ((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[])
        .filter((x) => !x.deleted && x.data.html?.concept).map((x) => ({ id: x.id, concept: x.data.html!.concept! }));
    }
  }
  const dk = dateKey(now);
  const saved = await getMeta<DailySessionPlan>(key(dk)).catch(() => undefined);
  const plan = mergePlan(planActivities(input, now, o.newPerDay ?? 20), saved, now);
  await setMeta(key(dk), plan).catch(() => {});
  return plan;
}

/** Marks an activity started, done or skipped for today. */
export async function markActivity(plan: DailySessionPlan, id: string, status: DailyActivity["status"], now = Date.now()): Promise<DailySessionPlan> {
  const next = { ...plan, activities: plan.activities.map((a) => (a.id === id ? { ...a, status, ...(status === "done" ? { completedAt: now } : {}) } : a.status === "active" && status === "active" ? { ...a, status: "pending" as const } : a)) };
  await setMeta(key(plan.dateKey), next);
  const a = next.activities.find((x) => x.id === id);
  if (status === "done" && a) { const { logEvent } = await import("./store"); await logEvent(a.courseId, null, "daily_activity_completed", { kind: a.kind, id }); }
  return next;
}

/** The activity in progress today, if any (its course gets evidence found automatically in the chat). */
export async function activeActivity(now = Date.now()): Promise<DailyActivity | null> {
  const plan = await getMeta<DailySessionPlan>(key(dateKey(now))).catch(() => undefined);
  return plan?.activities.find((a) => a.status === "active") ?? null;
}
