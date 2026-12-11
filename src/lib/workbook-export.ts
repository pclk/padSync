import { db } from "./db";
import { htmlText } from "./html-page";
import { renderMarkdown } from "./markdown";
import { MARGIN_PX, PAPER, sheetsPdf, type Paper } from "./print-sheets";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import type { Block, CardEntity, CardStateEntity, FolderEntity, SectionEntity } from "./types";

// A printable self-test workbook (FT-038): the course's questions on what's weak, as clean paper
// pages — only the numbered question and room to write (never earlier ink, notes or solutions) — and,
// after them, an answer key under the same numbers.

export interface WorkbookQuestion { number: number; conceptId?: string; title?: string; marks?: number; blocks: Block[]; solutionMd: string; writingSpacePx: number; cite?: string }
export interface WorkbookOptions { paper: Paper; maxQuestions: number; template: "plain" | "lines" | "grid" | "dots"; includeAnswerKey: boolean }
export const DEFAULT_WORKBOOK: WorkbookOptions = { paper: "a4", maxQuestions: 8, template: "lines", includeAnswerKey: true };
export const MIN_WRITING_PX = 240;

const SPACE_PX = { xs: 120, s: 240, m: 420, l: 640, xl: 900 } as const;

/** A question page's printed content: its blocks, with any answer left out (an HTML page's solutions go to the key). */
function questionOf(s: SectionEntity): { blocks: Block[]; solution: string } {
  if (s.data.html) {
    const tpl = document.createElement("template");
    tpl.innerHTML = s.data.html.body;
    const hidden = [...tpl.content.querySelectorAll("details.solution, .solution, [data-solution]")];
    const solution = hidden.map((el) => htmlText(el.outerHTML)).join("\n\n");
    hidden.forEach((el) => el.remove());
    return { blocks: [{ type: "markdown", text: htmlText(tpl.innerHTML) }], solution: [s.data.solution, solution].filter(Boolean).join("\n\n") };
  }
  return { blocks: s.data.blocks.filter((b) => b.type !== "space"), solution: s.data.solution ?? "" };
}

/** The course's problems, those on weak concepts first (open gaps, cards often forgotten), else by order. */
export async function selectWorkbookQuestions(courseId: string, o: Pick<WorkbookOptions, "maxQuestions"> = DEFAULT_WORKBOOK): Promise<{ questions: WorkbookQuestion[]; weakFound: boolean }> {
  const nbs = await courseNotebooks(courseId);
  const ids = new Set(nbs.map((n) => n.id));
  const weak = new Map<string, number>();
  for (const r of await courseStudy(courseId)) { const open = r.data.gaps.filter((g) => !g.closedAt).length; if (open) weak.set(r.data.concept, open * 2); }
  const cards = ((await db.entities.where("kind").equals("card").toArray()) as CardEntity[]).filter((c) => !c.deleted && ids.has(c.notebookId));
  const lapses = ((await db.entities.where("kind").equals("cardstate").toArray()) as CardStateEntity[]).filter((s) => !s.deleted && s.data.lapses);
  for (const s of lapses) { const c = cards.find((x) => x.id === s.parentId); if (c?.data.concept) weak.set(c.data.concept, (weak.get(c.data.concept) ?? 0) + s.data.lapses); }
  const problems: (SectionEntity & { concept?: string })[] = [];
  for (const nb of nbs) {
    for (const s of (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]) {
      if (s.deleted || s.data.kind !== "problem" || !s.data.solution) continue;
      problems.push({ ...s, concept: s.data.tags?.find((t) => /^C\d/.test(t)) ?? s.data.html?.concept });
    }
  }
  const score = (p: { concept?: string }) => (p.concept ? weak.get(p.concept) ?? 0 : 0);
  problems.sort((a, b) => score(b) - score(a) || a.notebookId.localeCompare(b.notebookId) || a.data.order - b.data.order);
  const questions = problems.slice(0, o.maxQuestions).map((s, i): WorkbookQuestion => {
    const { blocks, solution } = questionOf(s);
    const space = s.data.blocks.find((b): b is Extract<Block, { type: "space" }> => b.type === "space");
    return {
      number: i + 1, ...(s.concept ? { conceptId: s.concept } : {}), ...(s.data.title ? { title: s.data.title } : {}), ...(s.data.marks ? { marks: s.data.marks } : {}),
      blocks, solutionMd: solution,
      writingSpacePx: Math.max(MIN_WRITING_PX, space ? SPACE_PX[space.size as keyof typeof SPACE_PX] ?? MIN_WRITING_PX : (s.data.marks ?? 4) * 60),
      ...(s.data.sources?.[0]?.name ? { cite: s.data.sources[0].name } : {}),
    };
  });
  return { questions, weakFound: weak.size > 0 };
}

/** How tall a question's printed text is, roughly (lines of 90 characters at 22 px). */
const textHeight = (q: WorkbookQuestion) => 40 + Math.ceil(q.blocks.map((b) => ("text" in b ? b.text : b.type === "image" ? "\n".repeat(12) : "")).join("\n").length / 90 + 1) * 22;

/**
 * Pages for the questions (each whole on one page, its writing room capped to fit) and, after them,
 * the answer key's: the same numbers, the key never on a question page.
 */
export function paginateWorkbook(questions: WorkbookQuestion[], paper: Paper, includeAnswerKey = true): { questionPages: WorkbookQuestion[][]; answerPages: WorkbookQuestion[][] } {
  const room = PAPER[paper].h - 2 * MARGIN_PX - 40;
  const pack = (height: (q: WorkbookQuestion) => number) => {
    const pages: WorkbookQuestion[][] = [];
    let used = room + 1;
    for (const q of questions) {
      const h = Math.min(room, height(q));
      if (used + h > room) { pages.push([]); used = 0; }
      pages.at(-1)!.push(q);
      used += h;
    }
    return pages;
  };
  return {
    questionPages: pack((q) => textHeight(q) + q.writingSpacePx),
    answerPages: includeAnswerKey ? pack((q) => 40 + Math.ceil(q.solutionMd.length / 90 + 1) * 20) : [],
  };
}

const ruled = (template: WorkbookOptions["template"]) => template === "lines" ? "repeating-linear-gradient(#fff 0 31px,#cbd5e1 31px 32px)" : template === "grid" ? "linear-gradient(#e2e8f0 1px,transparent 1px) 0 0/24px 24px,linear-gradient(90deg,#e2e8f0 1px,transparent 1px) 0 0/24px 24px" : template === "dots" ? "radial-gradient(#cbd5e1 1px,transparent 1px) 0 0/24px 24px" : "none";

/** The sheets' HTML: questions (no answers), then the answer key. */
export function workbookSheets(title: string, pages: ReturnType<typeof paginateWorkbook>, o: WorkbookOptions): string[] {
  const room = PAPER[o.paper].h - 2 * MARGIN_PX - 40;
  const q = (x: WorkbookQuestion, h: number) => `<section class="wb-q" data-q="${x.number}"><p class="wb-n"><b>Q${x.number}</b>${x.title ? ` ${x.title}` : ""}${x.marks ? ` <span>[${x.marks}]</span>` : ""}</p>${x.blocks.map((b) => b.type === "image" ? `<img src="${b.src}" style="max-width:100%;max-height:300px">` : "text" in b ? renderMarkdown(b.text) : "").join("")}<div class="wb-space" style="height:${Math.min(x.writingSpacePx, Math.max(MIN_WRITING_PX, h - textHeight(x)))}px;background:${ruled(o.template)}"></div></section>`;
  const sheets = pages.questionPages.map((page, i) => `${i === 0 ? `<h1>${title}</h1>` : ""}${page.map((x) => q(x, room / page.length)).join("")}`);
  pages.answerPages.forEach((page, i) => sheets.push(`${i === 0 ? "<h1>Answer key</h1>" : ""}${page.map((x) => `<section class="wb-a" data-a="${x.number}"><p><b>Q${x.number}</b>${x.conceptId ? ` · ${x.conceptId}` : ""}${x.cite ? ` · ${x.cite}` : ""}</p>${renderMarkdown(x.solutionMd || "_(no solution)_")}</section>`).join("")}`));
  return sheets;
}

export const WORKBOOK_CSS = ".print-sheet{font:13px/1.45 system-ui,sans-serif;color:#111}.print-sheet h1{font-size:18px;margin:0 0 12px}.wb-q{margin-bottom:14px;break-inside:avoid}.wb-n{margin:0 0 6px}.wb-n span{color:#64748b}.wb-space{border:1px solid #cbd5e1;border-radius:6px;margin-top:6px}.wb-a{margin-bottom:10px;border-bottom:1px solid #e2e8f0}";

/** The workbook PDF for a course. */
export async function exportWorkbook(course: FolderEntity, o: WorkbookOptions = DEFAULT_WORKBOOK, capture?: Parameters<typeof sheetsPdf>[3], control?: Parameters<typeof sheetsPdf>[4]) {
  const { questions, weakFound } = await selectWorkbookQuestions(course.id, o);
  if (!questions.length) throw new Error("This course has no problems with solutions yet to put in a workbook.");
  const pages = paginateWorkbook(questions, o.paper, o.includeAnswerKey);
  const pdf = await sheetsPdf(workbookSheets(`${course.data.name} · Self-test`, pages, o), o.paper, WORKBOOK_CSS, capture, control);
  return { pdf, questions, pages, weakFound };
}
