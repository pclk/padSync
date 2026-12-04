import { z } from "zod";
import { askForJson, type Submit } from "./ask-job";
import type { BundleFile } from "./context";
import { db } from "./db";
import { htmlText } from "./html-page";
import { courseNotebooks } from "./sources";
import { courseStudy, saveStudy } from "./study";
import { createNotebook, logEvent } from "./store";
import type { FolderEntity, SectionData, SectionEntity } from "./types";

// Unfamiliar applications of familiar concepts (FT-026): after routine drills on a concept, a
// problem in a setting the student hasn't met that needs the same idea — eigenvalues after matrix
// drills, posed as a population's stability. The settings already practised and the course's own
// notation go to the Mac; the problem comes back with a hidden solution and the checkpoints that
// tell transferring the idea apart from doing the arithmetic. An attempt is assessed against them,
// and a failure to transfer is recorded on the concept's study record.

/** The settings the concept was already practised in: its pages' titles and first lines, and its study summary. */
export async function collectFamiliarContexts(courseId: string, concept: string): Promise<string[]> {
  const out = new Set<string>();
  for (const nb of await courseNotebooks(courseId)) {
    const sections = (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[];
    for (const s of sections) {
      if (s.deleted) continue;
      const about = s.data.html?.concept === concept || s.data.tags?.includes(concept) || (s.data.kind === "problem" && nb.data.title.includes(concept));
      if (!about) continue;
      const first = (s.data.html ? htmlText(s.data.html.body) : s.data.blocks.map((b) => ("text" in b ? b.text : "")).join(" ")).replace(/\s+/g, " ").trim().slice(0, 160);
      out.add(`${s.data.title ?? nb.data.title}${first ? `: ${first}` : ""}`);
    }
  }
  const study = (await courseStudy(courseId)).find((r) => r.data.concept === concept);
  if (study?.data.summary) out.add(`What the student understands: ${study.data.summary}`);
  return [...out].slice(0, 40);
}

export const TransferProblem = z.object({
  title: z.string().min(1).max(120),
  novelDomain: z.string().min(1).max(200),
  prompt: z.string().min(1).max(8000),
  solution: z.string().min(1).max(12000),
  transferCriteria: z.array(z.string().min(1).max(400)).min(2).max(6),
});
export type TransferProblem = z.infer<typeof TransferProblem>;

export const parseTransferProblem = (text: string): TransferProblem | null => {
  try { const r = TransferProblem.safeParse(JSON.parse(text)); return r.success ? r.data : null; } catch { return null; }
};

export const TRANSFER_QUESTION = (concept: string) => [
  `The student has practised concept ${concept} in the settings listed in \`familiar_contexts.json\`. \`reference.txt\` has the course's own definitions and notation.`,
  "Write ONE problem in a setting they haven't met that needs the same idea to solve (the surface changes; the reasoning doesn't). Use the course's notation; need nothing beyond the course's concepts up to this one and everyday knowledge. Give a full worked solution and 2–6 `transferCriteria`: checkpoints showing the idea was carried over (e.g. 'recognises stability depends on the dominant eigenvalue'), separate from arithmetic.",
  'Write `out/transfer.json`: { "title", "novelDomain", "prompt", "solution", "transferCriteria": [ … ] }. Maths in LaTeX inside \\( … \\).',
].join("\n");

export async function requestTransferProblem(courseId: string, concept: string, submit?: Submit): Promise<string> {
  const familiar = await collectFamiliarContexts(courseId, concept);
  const reference = (await courseNotebooks(courseId)).length ? await referenceFor(courseId, concept) : "";
  const files: BundleFile[] = [
    { path: "familiar_contexts.json", mime: "application/json", text: JSON.stringify(familiar) },
    { path: "reference.txt", mime: "text/plain", text: reference },
  ];
  return askForJson(courseId, TRANSFER_QUESTION(concept), files, submit);
}

async function referenceFor(courseId: string, concept: string) {
  const parts: string[] = [];
  for (const nb of await courseNotebooks(courseId)) {
    for (const s of (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]) {
      if (!s.deleted && s.data.html?.concept === concept) parts.push(htmlText(s.data.html.body));
    }
  }
  return parts.join("\n\n").slice(0, 60_000);
}

/** The problem as a page: room to work, the solution and the checkpoints hidden. */
export function transferSection(concept: string, p: TransferProblem, familiar: string[]): Omit<SectionData, "order" | "createdAt"> {
  return {
    kind: "problem", title: p.title, template: "dots", minHeight: 1032,
    blocks: [{ type: "markdown", text: p.prompt }, { type: "space", size: "xl" }],
    solution: p.solution, revealAfterAttempt: true, tags: ["transfer", concept],
    transferMeta: { conceptId: concept, familiarContexts: familiar, novelDomain: p.novelDomain, transferCriteria: p.transferCriteria },
  };
}

export async function saveTransferProblem(course: FolderEntity, concept: string, json: string) {
  const p = parseTransferProblem(json);
  if (!p) throw new Error("The Mac's problem was incomplete (it needs a solution and at least two checkpoints).");
  const familiar = await collectFamiliarContexts(course.id, concept);
  return createNotebook(`${course.data.name} · ${concept} in a new setting: ${p.novelDomain}`, [transferSection(concept, p, familiar)], undefined, undefined, undefined, course.id);
}

// --- Assessing an attempt --------------------------------------------------------------------------

export const TransferAssessment = z.object({
  transferred: z.enum(["full", "partial", "none"]),
  criteriaResults: z.array(z.object({ criterion: z.string(), met: z.boolean(), note: z.string().default("") })).default([]),
  feedback: z.string().default(""),
  newGaps: z.array(z.string().min(1).max(300)).max(4).default([]),
});
export type TransferAssessment = z.infer<typeof TransferAssessment>;

export const parseAssessment = (text: string): TransferAssessment | null => {
  try { const r = TransferAssessment.safeParse(JSON.parse(text)); return r.success ? r.data : null; } catch { return null; }
};

export const ASSESS_QUESTION = [
  "`attempt.png` is the student's handwritten attempt at the problem in `problem.md`; `solution.md` is the reference solution and `criteria.json` the checkpoints of carrying the concept over.",
  "Judge each checkpoint met or not. `transferred`: \"full\" if the concept was carried over (an arithmetic slip doesn't change that), \"partial\" if mapped but not followed through, \"none\" if the student never brought the concept to bear. Say which in `feedback`, separating a failure to map the setting to the concept from a calculation slip. `newGaps`: what the student showed they don't yet see (empty if none).",
  'Write `out/assessment.json`: { "transferred", "criteriaResults": [{ "criterion", "met", "note" }], "feedback", "newGaps": [] }.',
].join("\n");

/** Sends the attempt (a render of the page) with the hidden solution and checkpoints. */
export async function assessTransferAttempt(section: SectionEntity, attemptPngBase64: string, submit?: Submit): Promise<string> {
  const m = section.data.transferMeta;
  if (!m) throw new Error("This page isn't a transfer problem.");
  const prompt = section.data.blocks.map((b) => ("text" in b ? b.text : "")).join("\n\n");
  return askForJson(section.notebookId, ASSESS_QUESTION, [
    { path: "problem.md", mime: "text/markdown", text: prompt },
    { path: "solution.md", mime: "text/markdown", text: section.data.solution ?? "" },
    { path: "criteria.json", mime: "application/json", text: JSON.stringify(m.transferCriteria) },
    { path: "attempt.png", mime: "image/png", base64: attemptPngBase64 },
  ], submit);
}

/** Records the verdict: what wasn't carried over becomes gaps on the concept (not repeated). */
export async function applyTransferAssessment(courseId: string, section: SectionEntity, a: TransferAssessment, now = Date.now()) {
  const concept = section.data.transferMeta!.conceptId;
  const gaps = a.transferred === "full" ? [] : a.newGaps.length ? a.newGaps : [`Didn't carry ${concept} over to ${section.data.transferMeta!.novelDomain}`];
  await saveStudy(courseId, concept, (d) => ({
    ...d,
    gaps: [...d.gaps, ...gaps.filter((t) => !d.gaps.some((g) => !g.closedAt && g.text === t)).map((text, i) => ({ id: `g-tr-${now}-${i}`, text, at: now }))],
  }));
  await logEvent(section.notebookId, section.id, "transfer_assessed", { concept, transferred: a.transferred, met: a.criteriaResults.filter((c) => c.met).length });
}
