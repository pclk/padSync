import type { BundleFile } from "./context";
import type { FolderEntity, NotebookEntity, SectionEntity, StudyData, StudyPhase } from "./types";

// The parts of the study record (study.ts) that need no database: the phases and `study.md`. The
// iPad app's renderer (ios/renderer/main.tsx) builds the same file from its own store with these.

export const STUDY_PHASES: Record<StudyPhase, { name: string; guide: string }> = {
  survey: {
    name: "Survey & Question",
    guide: [
      "The student is surveying this week's Overview: figures, the gist and the questions they'll be asked.",
      "Be a guide. Ask what they think a figure shows, what they already know, and what they would want to know.",
      "Don't answer the material yet: when they ask a real question about it, say it's a good one and that the Reference will answer it. Their questions are recorded and shown on the section until answered.",
    ].join(" "),
  },
  recite: {
    name: "Read & Recite",
    guide: [
      "The student is reading the Reference for this concept and explaining it in their own words (the Feynman technique).",
      "Be a curious, slightly naive student: ask them to explain, then ask \"why?\", ask for an example, catch jargon they haven't unpacked, wrong claims and gaps.",
      "Never explain the concept yourself: point to the exact quoted passage or lecture clip on the page that answers it, and let them try again.",
      "Check off, out loud and briefly, what's still missing: the key ideas named, no open misconceptions, one problem attempted. When they say they're done, accept it; what's missing is recorded and they move on.",
    ].join(" "),
  },
  review: {
    name: "Consolidation & Review",
    guide: [
      "The student has finished the week's Reference and is consolidating.",
      "Be an examiner and a peer: what is the one idea of this week? How do the concepts connect to each other and to earlier weeks? Which of the Overview's preview questions can they now do, and how would they start it?",
      "Bring up their open gaps from the week, one at a time. Don't lecture; ask.",
    ].join(" "),
  },
};

/** The phase a section is studied in: the Overview surveys, the Reference recites, its last section reviews. */
export function phaseOf(nb: Pick<NotebookEntity, "data">, section: Pick<SectionEntity, "data">): StudyPhase | null {
  const concept = section.data.html?.concept;
  if (!concept) return null;
  if (concept.startsWith("review-")) return "review";
  if (nb.data.doc?.endsWith("/overview")) return "survey";
  return "recite";
}

export const emptyStudy = (concept: string): StudyData => ({ concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 0 });

export const open = <T extends { closedAt?: number }>(xs: T[]) => xs.filter((x) => !x.closedAt);

/** `study.md` from rows already in hand: the iPad app's renderer calls this with what its own store has. */
export function studyFile(nb: Pick<NotebookEntity, "data">, section: Pick<SectionEntity, "data">, course: Pick<FolderEntity, "data">, record: StudyData | null): BundleFile | null {
  const phase = phaseOf(nb, section);
  if (!phase) return null;
  const concept = section.data.html!.concept!;
  const label = course.data.course?.concepts?.find((c) => c.id === concept)?.label ?? section.data.title ?? concept;
  const d = record ?? emptyStudy(concept);
  const list = (title: string, items: string[]) => (items.length ? `\n## ${title}\n${items.map((t) => `- ${t}`).join("\n")}\n` : "");
  const text = [
    `# Studying ${concept} ${label}: ${STUDY_PHASES[phase].name}`,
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
