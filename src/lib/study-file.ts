import type { BundleFile } from "./context";
import { conceptContextBlock, getConceptContextSummary, masteryFrom } from "./concept-context";
import { isActive } from "./follow-up-schedule";
import type { FolderEntity, NotebookEntity, SectionData, SectionEntity, StudyData, StudyPhase } from "./types";

// The parts of the study record (study.ts) that need no database: the phases and `study.md`. The
// iPad app's renderer (ios/renderer/main.tsx) builds the same file from its own store with these.

export const STUDY_PHASES: Record<StudyPhase, { name: string; guide: string }> = {
  survey: {
    name: "Survey & Question",
    guide: [
      "The student is surveying this week's Overview: figures, the gist and the questions they'll be asked.",
      "Be a guide. Ask what they think a figure shows, what they already know, and what they would want to know.",
      "Don't answer the material yet: when they ask a real question about it, say it's a good one and that the Lesson will answer it. Their questions are recorded and shown on the section until answered.",
    ].join(" "),
  },
  recite: {
    name: "Read & Recite",
    guide: [
      "The student is reading the Lesson for this concept and learning to explain it in their own words.",
      "Check the Concept Context first. If the concept is cold or low, a prerequisite is weak, or gaps are open, start with one or two quick spoken questions to find what they solidly know before asking for a full explanation.",
      "When a prerequisite is missing, or they ask you to walk them through it, explain one small step clearly in plain spoken words grounded in the Lesson page, then ask a quick check question before going on.",
      "Once the foundations click (or if the concept is already solid), fade into Feynman recitation: ask them to explain it in their own words, press on the warrants (\"why does that step hold?\"), catch jargon they haven't unpacked, and point to the exact passage or lecture clip on the page for small recall slips.",
      "Listen to how they say it: if they land on a right answer while hedging or guessing vaguely, ask why it holds before moving on.",
      "Check off, out loud and briefly, what's still missing: the key ideas named, no open misconceptions, one problem attempted. When they say they're done, accept it; what's missing is recorded and they move on.",
    ].join(" "),
  },
  problem: {
    name: "Problem Coaching",
    guide: [
      "The student is working a problem on this concept (a problem set, a diagnostic exercise or a practice problem), writing on the iPad as they talk.",
      "Be a coach, not a solver: ask what they are trying to show and what their next move is, and check each step or two they write or say against the page.",
      "When a step is wrong, ask about it rather than correcting it; when they are stuck, give the smallest useful nudge (which idea or result applies), and walk through a step only if a prerequisite is missing or they ask.",
      "Never give away the rest of the solution unless they ask to see it. When they finish, ask them to say in one sentence why the key step works.",
    ].join(" "),
  },
  review: {
    name: "Consolidation & Review",
    guide: [
      "The student has finished the week's Lesson and is consolidating.",
      "Be an examiner and a peer: what is the one idea of this week? How do the concepts connect to each other and to earlier weeks? Which of the Overview's preview questions can they now do, and how would they start it?",
      "Bring up their open gaps from the week, one at a time. Don't lecture; ask.",
    ].join(" "),
  },
};

export const CONCEPT_ID = /^C\d{1,3}(\.\d{1,3}){0,3}$/;

/** On problems written from the course's conversations (inferred-practice.ts), beside their concept's id. */
export const PRACTICE_TAG = "practice";

/** The course concept a section is about: a generated page's, or a problem's (its practice meta, follow-up or tag). */
export function conceptOf(section: Pick<SectionEntity, "data">): string | null {
  const d = section.data;
  if (d.html?.concept) return d.html.concept;
  if (d.kind !== "problem") return null;
  return d.transferMeta?.conceptId || d.followUp?.concept || d.tags?.find((t) => CONCEPT_ID.test(t)) || null;
}

/** The phase a section is studied in: the Overview surveys, the Reference recites, its last section reviews, a problem is coached. */
export function phaseOf(nb: Pick<NotebookEntity, "data">, section: Pick<SectionEntity, "data">): StudyPhase | null {
  const concept = conceptOf(section);
  if (!concept) return null;
  if (!section.data.html?.concept) return "problem";
  if (concept.startsWith("review-")) return "review";
  if (nb.data.doc?.endsWith("/overview")) return "survey";
  return "recite";
}

export const emptyStudy = (concept: string): StudyData => ({ concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 0 });

export const open = <T extends { closedAt?: number }>(xs: T[]) => xs.filter((x) => !x.closedAt);

type Gap = StudyData["gaps"][number];

/** What two wordings of one thing share: letters and digits of any script, and the maths signs that tell them apart. */
export const sameWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\p{Sm}]+/gu, " ").trim();

/**
 * A gap noticed (in place). One said before stays one entry: still open, it's left; closed, it opens
 * again under its own id, so its checks are dismissed and its practice counts. `settled`: ids the
 * same reading closed, which stay closed.
 */
export function noteGap(gaps: Gap[], g: { text: string; misconception?: boolean }, id: () => string, now: number, settled?: Set<string>) {
  const same = gaps.filter((x) => sameWords(x.text) === sameWords(g.text));
  const had = same.find((x) => !x.closedAt) ?? same.at(-1);
  if (!had) return void gaps.push({ id: id(), text: g.text, at: now, ...(g.misconception ? { misconception: true } : {}) });
  if (settled?.has(had.id)) return;
  if (g.misconception) had.misconception = true;
  if (had.closedAt) reopenGap(had, now);
}

export function reopenGap(g: Gap, now: number) {
  delete g.closedAt;
  g.at = now;
}

/** What practice on a concept is aimed at: the gap asked for, else the misconception noticed last. */
export function practiceTarget(d: StudyData | null | undefined, gapId?: string): Gap | null {
  const live = open(d?.gaps ?? []);
  if (gapId) return live.find((g) => g.id === gapId) ?? null;
  return live.filter((g) => g.misconception).sort((a, b) => b.at - a.at)[0] ?? null;
}

/** Whether a page was written for something still open on the record. */
export const aimedAtOpen = (data: SectionData, d: StudyData | null | undefined) =>
  open(d?.gaps ?? []).some((g) => data.targetGaps?.includes(g.id));

/** Whether a page's reason is gone: its delayed check was recorded or dismissed, or all it was written for is closed. */
export const practiceOver = (data: SectionData, d: StudyData | null | undefined) =>
  data.followUp ? !isActive(d?.followUps?.find((c) => c.id === data.followUp!.checkId)) : !!data.targetGaps?.length && !aimedAtOpen(data, d);

/** What else study.md's Concept Context reads: the course's other study records and its cards' recall by concept. */
export interface StudyExtras {
  studies?: StudyData[];
  /** Mean FSRS recall of each concept's cards now (src/lib/priority.ts mastery). */
  recall?: Record<string, number>;
}

/** `study.md` from rows already in hand (ported in PadModel/AskBundle.swift padsyncStudy). */
export function studyFile(nb: Pick<NotebookEntity, "data">, section: Pick<SectionEntity, "data">, course: Pick<FolderEntity, "data">, record: StudyData | null, extras: StudyExtras = {}): BundleFile | null {
  const phase = phaseOf(nb, section);
  if (!phase) return null;
  const concept = conceptOf(section)!;
  const concepts = course.data.course?.concepts ?? [];
  const label = concepts.find((c) => c.id === concept)?.label ?? section.data.title ?? concept;
  const d = record ?? emptyStudy(concept);
  // The record in hand is the newest for its concept, whatever the list says.
  const studies = new Map<string, StudyData>();
  for (const r of extras.studies ?? []) if (r?.concept) studies.set(r.concept, r);
  if (record) studies.set(concept, record);
  const context = conceptContextBlock(getConceptContextSummary(concept, concepts, studies, masteryFrom(studies, extras.recall)));
  const list = (title: string, items: string[]) => (items.length ? `\n## ${title}\n${items.map((t) => `- ${t}`).join("\n")}\n` : "");
  const text = [
    `# Studying ${concept} ${label}: ${STUDY_PHASES[phase].name}`,
    "",
    context,
    "",
    STUDY_PHASES[phase].guide,
    "Speak about the student's own record below when it helps (\"last time you weren't sure why…\"), but don't read it out.",
    d.summary ? `\n## What they understood last time\n${d.summary}\n` : "",
    list("Their open questions (from the Survey)", open(d.questions).map((q) => q.text)),
    list("Open gaps", open(d.gaps).map((g) => `${g.misconception ? "Misconception: " : ""}${g.text}`)),
    list("Misconceptions they've corrected", d.gaps.filter((g) => g.misconception && g.closedAt).map((g) => g.text)),
    d.interpretation ? `\nThe explanation that clicked for them: ${d.interpretation}.\n` : "",
    d.satisfied?.user ? `\nThey said they were satisfied with this concept on ${new Date(d.satisfied.user).toDateString()}.\n` : "",
    d.reopened ? `\nNew material arrived for it since (${d.reopened.what}): ask a short question about that rather than redoing everything.\n` : "",
  ].join("\n");
  return { path: "study.md", mime: "text/markdown", text };
}
