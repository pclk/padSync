import type { InkOptions } from "../../bridge/ink-steps";
import type { QualitySettings, LearningOptions } from "../../bridge/course-workflow";
import { formatPageNumbers, pageNumbers, pageRanges } from "../../bridge/page-ranges";
import type { WeekAssignment } from "../../bridge/week-assignment";
import { bookPdf } from "./course-processing";
import { isTextbook } from "./supplementary";
export { isTextbook } from "./supplementary";
import type { CourseConcept, CourseData, SourceEntity } from "./types";

export interface FileChoice {
  week?: number;
  role?: "reference" | "hold" | "replace";
  pages?: string;
  fingerprint?: string;
}
export interface SourcePlan extends Omit<InkOptions, "inkDetail">, LearningOptions {
  requireAll?: boolean;
  // An explicit null selects Automatic, including on older Mac clients.
  inkDetail?: InkOptions["inkDetail"] | null;
  mode: "all" | "through" | "only";
  week: number;
  lectures: boolean;
  lectureGroup?: number;
  quality?: QualitySettings;
  handwriting?: import("../../bridge/handwriting").VerificationMode;
  autoAssign?: boolean;
  matches?: { syllabus: string; admin?: string; files: Record<string, WeekAssignment> };
  files: Record<string, FileChoice>;
}
export const qualityOptions: { key: keyof QualitySettings; label: string; initial: boolean }[] = [
  { key: "holdWeak", label: "Hold severely damaged scans for review", initial: true },
  { key: "allowUncertain", label: "Allow uncertain AI matches in All weeks", initial: false },
  { key: "keepDuplicates", label: "Include identical copies", initial: false },
  { key: "includeRecordings", label: "Allow recordings alongside slides in automatic plans", initial: false },
  { key: "separateFiles", label: "Read each file in a separate AI call", initial: false },
  { key: "wholeMathsPages", label: "Transcribe full maths pages instead of cropping", initial: false },
  { key: "disablePageReuse", label: "Disable page reuse across revised and shared PDFs", initial: false },
];
export function qualityControls(plan: SourcePlan) {
  return qualityOptions.filter(o=>plan.teaching==="faithful" || (o.key!=="wholeMathsPages" && o.key!=="disablePageReuse")).map(({ key, label, initial }) => ({key, label, enabled: plan.quality?.[key] ?? initial}));
}

export const defaultHandwriting = { inkDetail: "complete", handwriting: "balanced" } as const;
export function learningSettings(plan: SourcePlan) {
  return { teaching: plan.teaching ?? "balanced", reservePercent: plan.reservePercent ?? 0 };
}
export const defaultPlan: SourcePlan = { mode: "all", week: 1, lectures: false, files: {}, ...defaultHandwriting };

// Saved plans replace the fallback object, so resolve missing fields on read too.
export function handwritingSettings(plan: SourcePlan) {
  const { inkDetail = defaultHandwriting.inkDetail, handwriting = defaultHandwriting.handwriting } = plan;
  return { inkDetail: inkDetail ?? undefined, handwriting };
}

export function courseWeeks(course: CourseData) {
  const values = (course.concepts ?? []).map((c) => c.week);
  return [...new Set(values.filter((n): n is number => Number.isInteger(n) && !!n && n > 0))].sort((a, b) => a - b);
}
// Planning can start before topic approval. Only teaching weeks with an
// approved concept can actually receive a scoped update.
export function pickerWeeks(course: CourseData, sources: SourceEntity[], plan: SourcePlan) {
  const options = new Set([...courseWeeks(course), ...(course.weeks ?? []).map((w) => w.n)]);
  for (const source of sources) {
    if (source.deleted || source.data.state === "deleted") continue;
    options.add(inferWeek(source.data.path, plan.lectures));
    options.add(fileChoice(plan, source).week ?? 0);
  }
  if (plan.mode !== "all") options.add(plan.week);
  return [...options].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
}
export function scopeWeeks(plan: SourcePlan, weeks: number[]) {
  if (plan.mode === "all") return undefined;
  return weeks.filter((n) => n === plan.week || (plan.mode === "through" && n < plan.week));
}
function teachingWeek(topic: CourseConcept | undefined, byId: Map<string, CourseConcept>) {
  const seen = new Set<string>();
  while (topic && topic.week === undefined && topic.parent && !seen.has(topic.id)) {
    seen.add(topic.id);
    topic = byId.get(topic.parent);
  }
  return topic?.week;
}

export function selectedTopics(concepts: CourseConcept[], scope?: number[]) {
  if (!scope) return concepts;
  const byId = new Map(concepts.map((c) => [c.id, c]));
  return concepts.filter((c) => {
    const week = teachingWeek(c, byId);
    return !!week && scope.includes(week);
  });
}
export function scopeLabel(plan: SourcePlan) {
  const weeks = plan.mode === "all" ? "All weeks" : (plan.mode === "through" ? "Through Week " : "Only Week ") + plan.week;
  return plan.lectureGroup ? weeks + " · L" + plan.lectureGroup + " and shared" : weeks;
}

// Lecture 2 and L02 often number a session. Only filter unambiguous group tags.
// A shared file (L1/L2, L1 & 2, etc.) stays eligible for every group.
function lectureGroup(path: string) {
  const tags = [...path.matchAll(/(?:^|[^a-z0-9])(?:lecture[ _-]*group[ _-]*|l)([1-9]\d?)(?![a-z0-9])/gi)];
  if (!tags.length || tags.some(t => t[1] !== tags[0][1]) || /\bL\d+\s*[-–&+,/]\s*\d+\b/i.test(path)) return 0;
  return Number(tags[0][1]);
}

export function inLectureGroup(plan: SourcePlan, path: string) {
  const group = lectureGroup(path);
  return !plan.lectureGroup || !group || plan.lectureGroup === group;
}

// Dates, years, tutorial numbers, L1 lecture groups and problem numbers aren't week labels.
export function inferWeek(path: string, lectures: boolean) {
  const extract = (pattern: RegExp) => {
    const hits = [...path.matchAll(pattern)];
    if (!hits.length) return undefined;
    const first = Number(hits[0][1]);
    return first && hits.every((m) => +m[1] === first && !m[2]) ? first : 0;
  };
  return (
    extract(/(?:^|[^a-z0-9])(?:week|wk|w)[ ._-]*0*(\d{1,2})(?!\d)(\s*(?:[-–&+,]|to)\s*\d{1,2}(?!\d))?/gi) ??
    (lectures
      ? extract(/(?:^|[^a-z0-9])(?:lecture|lec)[ ._-]*0*(\d{1,2})(?!\d)(\s*(?:[-–&+,]|to)\s*\d{1,2}(?!\d))?/gi)
      : 0) ??
    0
  );
}
export function fileChoice(plan: SourcePlan, s: SourceEntity) {
  const entry = plan.files[s.id];
  if (!entry || !Object.hasOwn(plan.files, s.id)) return {};
  if (entry.fingerprint && entry.fingerprint !== s.data.fingerprint) {
    // A new edition can move page numbers. Do not quietly read the whole replacement.
    return { week: entry.week, role: entry.pages ? ("hold" as const) : entry.role === "replace" ? undefined : entry.role };
  }
  return entry;
}

/** Textbooks to leave off the pages: held ones, and every one when the preset leaves books out. */
export function skippedBooks(sources: SourceEntity[], plan: SourcePlan, excludeBooks = false) {
  return sources.filter((s) => {
    const { role, pages } = fileChoice(plan, s);
    if (s.deleted || !/\.pdf$/i.test(s.data.path)) return false;
    return role === "hold" || role === "replace" || (excludeBooks && !pages && (bookPdf(s.data.path) || isTextbook(s.data)));
  }).map((s) => s.id);
}

// Related links, study activity and page edits do not change the syllabus.
export function syllabusKey(course: CourseData) {
  return JSON.stringify([
    course.code,
    course.weeks?.map(({ n, from, label }) => [n, from, label]),
    course.concepts?.map(({ id, label, parent, week }) => [id, label, parent, week]),
  ]);
}

/** The schedule is course-wide, even when matching a single tutorial. Never read
 * a held document or expand a page choice to the whole administrative file. */
export function assignmentAdmin(sources: SourceEntity[], plan: SourcePlan) {
  const files = sources.filter(s => {
    const d = s.data;
    if (s.deleted || d.state === "deleted" || d.class !== "admin" || d.supplementary || isTextbook(d) ||
        !inLectureGroup(plan, d.path)) return false;
    const choice = fileChoice(plan, s);
    return !choice.role && (!choice.pages || choice.pages === "all");
  });
  const key = JSON.stringify(files.map(({data}) => [data.path, data.fingerprint]).sort());
  return { files, key };
}

export function sourceSelection(
  sources: SourceEntity[],
  plan: SourcePlan,
  course: CourseData,
  picked?: string[],
  excludeBooks = false,
  direct = false,
) {
  const weeks = courseWeeks(course);
  const scope = scopeWeeks(plan, weeks);
  const matches = plan.matches && plan.matches.syllabus === syllabusKey(course) &&
    (plan.matches.admin === undefined || plan.matches.admin === assignmentAdmin(sources, plan).key) ? plan.matches.files : undefined;
  const topics = new Map(course.concepts?.map((c) => [c.id, c]));
  // Match sourceTopics in the reader. Balanced and Learning-first can use an
  // undated topic in any week. A child inherits its parent's week.
  const requiresDatedTopics = plan.teaching !== "faithful" && weeks.length > 0 &&
    !course.concepts?.some(c => !teachingWeek(c, topics));
  const matchFor = (s: SourceEntity) => {
    const match = matches?.[s.id];
    if (!match || match.fingerprint !== s.data.fingerprint || inferWeek(s.data.path, plan.lectures)) return;
    if (match.path !== undefined && match.path !== s.data.path) return;
    const pages = fileChoice(plan, s).pages;
    try {
      if (match.pages !== (pages && pages !== "all" ? pageRanges(pages) : undefined)) return;
    } catch {
      return;
    }
    if (match.week && (match.basis
      ? !weeks.includes(match.week) && !course.weeks?.some(w => w.n === match.week)
      : !match.topic || teachingWeek(topics.get(match.topic), topics) !== match.week)) return;
    if (match.segments?.some((p) => teachingWeek(topics.get(p.topic), topics) !== p.week)) return;
    return match;
  };
  const want = picked ? new Set(picked) : null;
  const live = sources.filter((s) => !s.deleted && s.data.state !== "deleted");
  const base = live.filter((s) => (want ? want.has(s.id) : s.data.state !== "processed"));
  const byId = new Map(live.map((s) => [s.id, s]));
  const byHash = new Map<string, string>(),
    byName = new Map<string, string>();
  const stem = (path: string) =>
    path
      .split("/")
      .pop()!
      .toLowerCase()
      .replace(/\.[^.]+$/, "")
      .replace(/(?:[ _-]+(?:copy|export|print|handout|annotated|full|slides|recording|\(\d+\)))+$/i, "")
      .replace(/[^\p{L}\p{N}]/gu, "");
  const inferredWeek = (s: SourceEntity) => inferWeek(s.data.path, plan.lectures) || matchFor(s)?.week || 0;
  const getWeek = (s: SourceEntity) => fileChoice(plan, s).week ?? inferredWeek(s);
  const slides = new Set<number>();
  for (const s of [...live].sort((a, b) => Number(b.data.state === "processed") - Number(a.data.state === "processed"))) {
    if (!byHash.has(s.data.fingerprint)) byHash.set(s.data.fingerprint, s.id);
    const name = stem(s.data.path);
    if (name.length > 5 && !byName.has(name)) byName.set(name, s.id);
    if (/\.(?:pptx?|pdf)$/i.test(s.data.path) && s.data.class === "readable") slides.add(getWeek(s));
  }
  const groups = new Set(live.map(s => lectureGroup(s.data.path)));
  if (plan.lectureGroup) groups.add(plan.lectureGroup);
  groups.delete(0);
  const rows = live
    .filter((s) => s.data.state !== "processed" || want?.has(s.id))
    .map((s) => {
      const d = s.data,
        choice = fileChoice(plan, s),
        match = matchFor(s),
        segments = choice.week == null ? match?.segments : undefined,
        selected = segments?.filter((p) => !scope || scope.includes(p.week)),
        inferred = inferWeek(d.path, plan.lectures) || selected?.[0]?.week || match?.week || 0,
        week = choice.week ?? inferred;
      const pdf = /\.pdf$/i.test(d.path);
      const read = d.processed?.fingerprint === d.fingerprint && !d.processed.stale ? d.processed.parts : undefined;
      const warnings: string[] = [];
      const same = byHash.get(d.fingerprint),
        similar = byName.get(stem(d.path));
      const duplicate = same !== s.id ? byId.get(same!) : undefined;
      if (duplicate) warnings.push("Identical to " + duplicate.data.path);
      else if (similar && similar !== s.id) warnings.push("Possible alternate export of " + byId.get(similar)!.data.path);
      if (d.class === "video" && week && slides.has(week))
        warnings.push("Same week as slides. Check for repeated material.");
      if (d.error) warnings.push(d.error);
      if (!d.size) warnings.push("Empty file");
      if (d.processed?.mathsPictures?.length) warnings.push("Previous maths readings disagreed");
      if (read?.length) warnings.push("Already read PDF pages " + read.join(", "));
      let pages: string | undefined;
      let reason = "";
      if (segments && selected) {
        const prior = new Set(read?.flatMap((r) => [...pageNumbers(r)]));
        const fresh = selected.flatMap((p) => [...pageNumbers(p.from + "-" + p.to)]).filter((n) => !prior.has(n));
        if (!fresh.length) reason = selected.length ? "Selected pages already read" : "Outside selected weeks";
        else pages = formatPageNumbers(fresh);
      } else if (choice.pages && choice.pages !== "all") {
        try {
          pages = pageRanges(choice.pages);
          if (!pdf) reason = "Only PDFs support page selection";
          if (read?.length) {
            const prior = new Set(read.flatMap((r) => [...pageNumbers(r)]));
            const fresh = [...pageNumbers(pages)].filter((n) => !prior.has(n));
            if (!fresh.length) reason = "Selected pages already read";
            else if (fresh.length < pageNumbers(pages).size) reason = "Choose pages outside the ranges already read";
          }
        } catch (e) {
          reason = (e as Error).message;
        }
      } else if (read?.length && choice.pages !== "all") reason = "Choose more pages or enter all";
      // On every week it covers, unless you chose its pages or an ordinary reading of it.
      const textbook = plan.teaching !== "faithful" && isTextbook(d) && !pages && !reason;
      // Matching is a separate course-wide pass over unassigned files. Keep every
      // other gate, including explicit "Leave unassigned" and previously read pages.
      const outsideGroup = !inLectureGroup(plan, d.path);
      const canAssign =
        !outsideGroup &&
        !textbook &&
        !d.supplementary &&
        !!weeks.length &&
        !reason &&
        !choice.role &&
        choice.week == null &&
        !week &&
        (!want || want.has(s.id)) &&
        d.class !== "admin" &&
        (d.state !== "processed" || !!want) &&
        d.size > 0 &&
        (!bookPdf(d.path) || !!pages || (!excludeBooks && (choice.pages === "all" || !!want)));
      const assignment = textbook
        ? "Textbook · matched to every week it covers"
        : choice.week == null && match
          ? segments
            ? "AI · " + segments.map((p) => "Week " + p.week + " pp. " + p.from + "–" + p.to).join(" · ")
            : match.week
              ? `AI · Week ${match.week} · ${match.basis ?? topics.get(match.topic!)?.label}` +
                (pdf && match.page ? ` · p. ${match.page}` : "")
              : match.reason
          : undefined;
      // Direct file actions take precedence over the scheduled week filter.
      // Never expand a multi-week page selection or override a file hold.
      const explicit = direct && want?.has(s.id) && !segments;
      if (d.supplementary && !textbook) reason = "Supplementary · kept out of the lessons";
      else if (choice.role && !(textbook && choice.role === "reference"))
        reason =
          choice.role === "reference" ? "Reference only" : choice.role === "replace" ? "Waiting for replacement" : "On hold";
      else if (want && !want.has(s.id)) reason = "Not selected";
      else if (outsideGroup) reason = "Outside selected lecture group · L" + lectureGroup(d.path);
      else if (textbook) reason = excludeBooks ? "Books excluded by preset" : want ? "" : "Textbook · joins each week’s pages without processing";
      else if (!explicit && !scope && !week && match && choice.week == null && !plan.quality?.allowUncertain) reason = "Check uncertain week match";
      else if (!explicit && scope && !week) reason = "Assign a week";
      else if (!explicit && scope && (plan.mode === "only" ? week !== plan.week : week > plan.week)) reason = "Outside selected weeks";
      else if (!explicit && scope && !scope.includes(week)) reason = "Awaiting Week " + week + " topics";
      else if (excludeBooks && bookPdf(d.path) && !pages) reason = "Books excluded by preset";
      return {
        id: s.id,
        path: d.path,
        name: d.name,
        fingerprint: d.fingerprint,
        size: d.size,
        pdf,
        admin: d.class === "admin",
        week,
        // Keep this independent of the saved scope. Ticking a file can override
        // the scope, but it can't give a new week its first approved topic.
        needsTopics: requiresDatedTopics && week > 0 && !weeks.includes(week) && d.class !== "admin" && !textbook,
        inferred,
        assignment,
        attempted: !!match,
        canAssign,
        choice,
        pages,
        warnings,
        duplicate: !!duplicate,
        reason,
        video: d.class === "video",
        book: bookPdf(d.path),
        textbook,
      };
    });
  // Deduplicate only among eligible copies, after all holds, week and range choices.
  // A copy outside this group must never block the selected one.
  if (!plan.quality?.keepDuplicates) {
    const seen = new Map<string, string>();
    if (!want) for (const s of live) {
      const d = s.data;
      if (d.processed?.stale || !d.fingerprint || d.processed?.fingerprint !== d.fingerprint || !inLectureGroup(plan, d.path) || fileChoice(plan,s).role) continue;
      const parts = d.processed.parts?.length ? d.processed.parts : d.state === "processed" ? [undefined] : [];
      for (const part of parts) seen.set(JSON.stringify([d.fingerprint, getWeek(s), part, d.class]), d.path);
    }
    for (const row of rows) {
      if (row.reason || !row.fingerprint) continue;
      const key = JSON.stringify([row.fingerprint, row.week, row.pages, byId.get(row.id)?.data.class]);
      const copy = seen.get(key);
      if (copy && copy !== row.path) {
        row.reason = "Duplicate of " + copy;
        row.canAssign = false;
      } else seen.set(key, row.path);
    }
  }
  const included = rows.filter((row) => !row.reason);
  const awaitingTopics = included.filter(row => row.needsTopics);
  const ids = new Set(included.map((r) => r.id));
  const outsideScope = direct && scope && included.some(row=>!row.textbook && !scope.includes(row.week));
  return {
    rows,
    topicWeeksNeeded: [...new Set(awaitingTopics.map(row => row.week))].sort((a, b) => a - b),
    allNeedTopics: included.length > 0 && awaitingTopics.length === included.length,
    groups: [...groups].sort((a, b) => a - b),
    candidates: rows.filter((row) => row.canAssign),
    scope: outsideScope ? undefined : scope,
    label: outsideScope ? "Selected files" : scopeLabel(plan),
    /** The week each file belongs to, read already or not. */
    fileWeeks: Object.fromEntries(live.map((s) => [s.id, getWeek(s)])) as Record<string, number>,
    files: base.filter((s) => ids.has(s.id)),
    sourceWeeks: Object.fromEntries(included.map((r) => [r.id, r.week])),
    pageRanges: Object.fromEntries(included.flatMap((r) => (r.pages ? [[r.id, r.pages]] : []))) as Record<string, string>,
  };
}

export type SelectionRow = ReturnType<typeof sourceSelection>["rows"][number];

/**
 * The files a direct run refuses, with why: held, another lecture group's, a copy. One of them stops the
 * whole run, so Select all leaves them out. Of two copies, the one already read is kept.
 */
export function refusedFiles(sources: SourceEntity[], plan: SourcePlan, course: CourseData, excludeBooks = false) {
  const all = [...sources].sort((a, b) => Number(b.data.state === "processed") - Number(a.data.state === "processed"));
  const { rows } = sourceSelection(all, plan, course, all.map((s) => s.id), excludeBooks, true);
  return Object.fromEntries(rows.flatMap((r) => (r.reason ? [[r.id, r.reason]] : []))) as Record<string, string>;
}
/** Options independent of the current checkmarks, so an unchecked file stays selectable.
 * Include rereads explicitly, then apply the same holds, page and week checks as a run. */
export function checklistFiles(sources: SourceEntity[], plan: SourcePlan, course: CourseData, excludeBooks = false) {
  const all = [...sources].sort((a, b) => Number(b.data.state === "processed") - Number(a.data.state === "processed"));
  return sourceSelection(all, plan, course, all.map(s => s.id), excludeBooks).rows
    .filter(r => !r.textbook)
    .map(({ id, week, reason, pages, canAssign, assignment, choice }) => ({ id, week, reason, pages, canAssign, assignment, choice }));
}

export type PlanEdit = Partial<Omit<SourcePlan, "files" | "matches">> & {
  id?: string;
  fingerprint?: string;
  choice?: FileChoice;
};

export function editPlan(plan: SourcePlan, edit: PlanEdit, sources: SourceEntity[]): SourcePlan {
  const { id, fingerprint, choice, ...settings } = edit;
  if (!id) return { ...plan, ...settings };
  const row = sources.find((s) => s.id === id);
  if (!row || row.data.fingerprint !== fingerprint) throw new Error("The file changed. Reload the list.");
  const files = { ...plan.files };
  if (choice && (choice.role || choice.pages || choice.week != null)) files[id] = { ...choice, fingerprint };
  else delete files[id];
  return { ...plan, files };
}

// Share the exact same list with the presets. Each preset then applies its own book preference.
export function estimateFiles(selection: ReturnType<typeof sourceSelection>) {
  // A textbook isn't read as a file: a few sections of it go to one or two calls a week.
  const books = new Set(selection.rows.filter((r) => r.textbook).map((r) => r.id));
  return selection.files.filter((s) => !books.has(s.id)).map((s) => (selection.pageRanges[s.id] ? { ...s, readingPages: selection.pageRanges[s.id] } : s));
}
