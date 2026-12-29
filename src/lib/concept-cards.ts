// Concept generation, week-wide checks and requested edits all use the same Reference context.
import { db } from "./db";
import { cardChecks, cardRow, liveCards, newCard, parseCardChanges, saveCards } from "./cards";
import { courseOf, courseStudy } from "./study";
import { getThread } from "./chat-api";
import { stackedInk } from "./page-ink";
import { listNotebooks, liveSections, pageChildren } from "./store";
import { sectionSource } from "./export";
import { courseNotebooks } from "./sources";
import { sameWords } from "./study-file";
import { blobToBase64 } from "./ask-bundle";
import { paintStrokes } from "@/ink/render";
import { strokeBox, unionBox } from "@/ink/geometry";
import { fileBytes, MAX_BUNDLE_BYTES } from "./bundle";
import { showNotice } from "./course-jobs";
import { pipelineJobModel } from "./task-models";
import { PAGE_WIDTH, type CardEntity, type NotebookEntity, type SectionEntity, type StrokeEntity } from "./types";
import type { BundleFile } from "./context";

type Mode = "make" | "check" | "revise";
interface Job { id: string; mode: Mode; notebook: string; section: string; concept: string; versions: Record<string,string>; at: number }
const PREFIX = "padsync.conceptCards.job.";
/** How cards are written (Anki Card Studio's rules, docs/developer/11-studying.md), whatever the job. */
const CARD_RULES = [
  "How to write a card:",
  "- One question per card, answerable in under a minute. No numbered sub-questions; split them.",
  "- Test understanding, not trivia: why something holds, when it applies, how to carry out a method, how two ideas differ, a precise definition or statement.",
  "- `type` is `basic` (front asks, back answers) or `cloze` (front has `{{c1::…}}` deletions of key terms or conditions, at most three; never blank a trivial word).",
  "- The back gives the answer first, briefly; a second line may explain.",
  "- `why`: four short lines: Tests: what a full answer needs. Why it matters: where it comes up. Common mistake: what students get wrong. Connects to: related concepts by name.",
  "- `source`: `{ \"quote\": …, \"cite\": … }`, the passage the card rests on, copied character for character from `reference.txt`, and the source it names there.",
  "- Use the student's record (`study.json`) and conversations (`discussions.txt`): each open gap or misconception gets a card that would catch the mistake; questions they asked are worth a card; reuse the explanation that clicked for them in `why`.",
  "- `ink-*.jpg` are the student's own handwriting on each section: see what they understood or got wrong. Never quote them as a source.",
  "- A card or two may connect the concept to another one (from the Lesson or the record), when the connection is examinable.",
  "- Don't repeat a card in `cards.json` or `other-cards.json` (the student's other cards on these concepts; those marked `declined` they turned down), reworded or not. Maths in LaTeX inside \\( … \\).",
].join("\n");

const taskText: Record<Mode,string> = {
  make: "Make 4–10 cards for the target concept (fewer for a small one), from its section of the Lesson and everything the student said and wrote about it.",
  revise: "Revise the cards in cards.json that have `feedback`: do what each asks. Keep each card's `id` and write the whole revised card. If the student doesn't understand a card, make it clearer or split it: the first part keeps the id, the others have none.",
  check: "Fact-check every card in cards.json against the Lesson, the conversations and the handwriting, before the student starts reviewing them. For each, give `{ \"id\", \"verdict\": \"ok\" | \"warning\" | \"error\", \"reason\" }`: error if it is wrong, contradicts the sources or what the student concluded in a conversation, or its quote isn't in the Reference; warning if it is ambiguous, duplicates another card, tests trivia or misses the point. Don't change the cards. Then add new cards (no `id`) for gaps no card covers: an open gap or misconception, or a key idea of the week.",
};


async function handwriting(section: SectionEntity) {
  const strokes = stackedInk(section.id, await pageChildren<StrokeEntity>(section.id, "stroke"));
  const box = unionBox(strokes.map(strokeBox));
  if (!box) return;
  const height = Math.max(1, box.maxY - box.minY + 32);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1.5, 2200 / height);
  canvas.width = Math.ceil(PAGE_WIDTH * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  ctx.translate(0, 16 - box.minY);
  paintStrokes(ctx, strokes);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((v) => v ? resolve(v) : reject(Error("Could not render handwriting.")), "image/jpeg", 0.8));
  return blobToBase64(blob);
}

/** What a card asks, whatever its cloze marks. */
const asks = (c: Pick<CardEntity, "data">) => sameWords(c.data.front.replace(/\{\{c\d+::(.*?)(?:::[^}]*)?\}\}/g, "$1"));

/** Every card in the course, whichever notebook it's in and whatever you decided about it. */
async function courseCards(notebookId: string) {
  const course = await courseOf(notebookId);
  const ids = new Set([notebookId, ...(course ? (await courseNotebooks(course.id)).map((n) => n.id) : [])]);
  return (await liveCards()).filter((c) => ids.has(c.notebookId));
}

export async function startConceptCards(notebookId: string, concept: string, mode: Mode) {
  const course = await courseOf(notebookId);
  const nb = await db.entities.get(notebookId) as NotebookEntity | undefined;
  if (!course || !nb?.data.doc) throw Error("Open a generated course Lesson first.");
  const doc = nb.data.doc.replace(/\/overview$/, "/reference");
  const reference = (await listNotebooks()).find((n) => n.data.doc === doc && n.data.folderId === nb.data.folderId);
  if (!reference) throw Error("Generate the week's Lesson first.");
  const sections = await liveSections(reference.id);
  const target = sections.find((s) => s.data.html?.concept === concept);
  if (!target && mode === "make") throw Error("The Lesson has no section for this concept.");
  const all = (await liveCards(reference.id)).filter((c) => c.data.status !== "excluded");
  const cards = mode === "revise" ? all.filter((c) => c.data.feedback && c.data.status === "pending" && !c.data.drafting) : all;
  if (mode !== "make" && !cards.length) throw Error(mode === "revise" ? "There are no change requests." : "Generate some cards for this week first.");
  const files: BundleFile[] = [];
  const text = (path: string, content: string) => files.push({path, mime: "text/plain", text: content});
  text("reference.txt", (await Promise.all(sections.map(async (s) => `# ${s.data.html?.concept ?? ""}\n${await sectionSource(s,true)}`))).join("\n\n"));
  const study = await courseStudy(course.id);
  text("study.json", JSON.stringify(study.map((s) => s.data)));
  text("cards.json", JSON.stringify(cards.map((c) => ({id:c.id,...c.data}))));
  const concepts = new Set(sections.map((s) => s.data.html?.concept));
  const sent = new Set(cards.map((c) => c.id));
  const others = (await courseCards(reference.id)).filter((c) => !sent.has(c.id) && !c.data.drafting && c.data.concept && concepts.has(c.data.concept));
  if (others.length) text("other-cards.json", JSON.stringify(others.map((c) => ({front:c.data.front,back:c.data.back,concept:c.data.concept,...(c.data.status === "excluded" ? {declined:true} : {})}))));
  const threads = [...new Set(study.filter((r) => concepts.has(r.data.concept)).flatMap((r) => r.data.conversations.map((c) => c.threadId)))];
  const discussions = [];
  for (const id of threads) {
    const { turns } = await getThread(id);
    discussions.push(...turns.map((t) => `Student: ${t.question}\nTutor: ${t.output}`));
  }
  // The most recent conversations first in importance: a long week is trimmed from the oldest.
  if (discussions.length) text("discussions.txt", discussions.join("\n\n").slice(-150_000));
  for (const [i,s] of sections.entries()) {
    const image = await handwriting(s);
    if (image) files.push({path:`ink-${i+1}-${s.data.html?.concept ?? "section"}.jpg`,mime:"image/jpeg",base64:image});
  }
  if (files.length > 64 || files.reduce((sum,f) => sum + fileBytes(f),0) > MAX_BUNDLE_BYTES) throw Error("This week's context is too large to send to your Mac in one job.");
  const model = await pipelineJobModel();
  const response = await fetch("/api/jobs", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
    kind:"ask",notebookId:reference.id,sectionId:target?.id ?? null,agent:model.agent,options:{...model.options,allowEdits:true},files,
    question:`${taskText[mode]}${mode === "make" ? ` Target concept: ${concept}.` : ""}\n\n${CARD_RULES}\n\nRead every supplied file first. Write \`out/cards.json\` as \`{ "cards": [ … ] }\`: each card \`{ "id"?, "type", "front", "back", "concept", "why", "source" }\`${mode === "check" ? " (and the verdicts, as above)" : ""}; \`concept\` is the concept id of the section it is about.`
  })});
  const body = await response.json();
  if (!response.ok || !body.job?.id) throw Error(body.error ?? "Could not submit card job.");
  const job: Job = {id:body.job.id,concept,mode,notebook:reference.id,section:target?.id ?? "",at:Date.now(),versions:Object.fromEntries(cards.map((c) => [c.id,c.hlc]))};
  localStorage.setItem(PREFIX + job.id, JSON.stringify(job));
  return reference.id;
}

/** Puts a finished job's cards in the approval queue. A new one asking what a card of the course already asks, or one you turned down, is left out. */
export async function applyConceptCards(job: Job, payload: string) {
  const items: unknown = JSON.parse(payload)?.cards;
  if (!Array.isArray(items)) throw Error("The model returned no card list.");
  const sections = await liveSections(job.notebook);
  const reference = (await Promise.all(sections.map((s) => sectionSource(s,true,true)))).join("\n").replace(/\s+/g," ");
  const rows: CardEntity[] = [];
  const asked = new Set((await courseCards(job.notebook)).map(asks));
  for (const [i,item] of items.entries()) {
    if (!item || typeof item !== "object") continue;
    if (item.id && !Object.hasOwn(job.versions,item.id)) continue;
    const existing = item.id ? await cardRow(item.id) as CardEntity | undefined : undefined;
    if (item.id && (!existing || existing.deleted || existing.notebookId !== job.notebook || existing.hlc !== job.versions[item.id])) continue;
    if (existing && job.mode === "check") {
      if (["ok","warning","error"].includes(item.verdict)) rows.push({...existing,data:{...existing.data,warnings:item.verdict === "ok" ? [] : [`${item.verdict}: ${String(item.reason ?? "Check against the source.")}`]}});
      continue;
    }
    // A make job only adds; a revise job changes the cards it was given and may add the parts of a split.
    if (job.mode === "make" && existing) continue;
    const {changes} = parseCardChanges(JSON.stringify([{...item,id:undefined}]),new Map());
    const data = changes[0]?.data;
    if (!data?.front) continue;
    const section = sections.find((s) => s.data.html?.concept === (job.mode === "make" ? job.concept : data.concept));
    if (!section) continue;
    const warnings = cardChecks(data as Parameters<typeof cardChecks>[0]).filter((w) => !w.startsWith("No source quote"));
    if (!data.source?.quote || !reference.includes(data.source.quote.replace(/\s+/g," "))) warnings.push("Its source quote isn't in the Lesson: check it.");
    const update = {...data,concept:section.data.html!.concept,status:"pending" as const,warnings};
    if (existing) rows.push({...existing,data:{...existing.data,...update,feedback:undefined,revisionOf:{front:existing.data.front,back:existing.data.back}}});
    else {
      const id = `card-${job.id}-${i}`;
      const card = {...newCard(job.notebook,section.id,update),id};
      if (asked.has(asks(card)) || await cardRow(id)) continue;
      asked.add(asks(card));
      rows.push(card);
    }
  }
  await saveCards(rows);
  return rows.length;
}

let started = false;
export function startConceptCardCollector() {
  if (started) return;
  started = true;
  const poll = async () => {
    try {
      for (const key of Object.keys(localStorage).filter((k) => k.startsWith(PREFIX))) {
        const run = async () => {
          const saved = localStorage.getItem(key);
          if (!saved) return;
          const job: Job = JSON.parse(saved);
          const res = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`);
          if (!res.ok && res.status !== 404) return;
          const body = await res.json();
          if (res.status === 404 || ["error","cancelled"].includes(body.job?.status)) {
            showNotice({tone:"error",message:body.job?.error || "The card job ended before it produced cards."});
          } else if (body.job?.status === "done") {
            const file = body.job.resultFiles?.find((f: {path:string}) => /(^|\/)cards\.json$/.test(f.path));
            if (!file?.text) showNotice({tone:"error",message:"The model returned no cards.json."});
            else {
              const n = await applyConceptCards(job,file.text);
              showNotice({tone:"done",message:`${n} cards received from the ${job.mode === "check" ? "weekly check" : "card job"}.`,href:`/cards?notebook=${encodeURIComponent(job.notebook)}&tab=approve`,action:"Review cards"});
            }
          } else return;
          localStorage.removeItem(key);
        };
        if (navigator.locks) await navigator.locks.request(key, run);
        else await run();
      }
    } finally { window.setTimeout(() => void poll().catch(() => {}),3500); }
  };
  void poll().catch(() => {});
}
