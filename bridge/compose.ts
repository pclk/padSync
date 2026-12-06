// Writing the week's study material from its sources (docs/developer/10-courses-and-pipeline.md, "Writing the pages"). For
// each concept the model arranges the sources into one explanation: the sources shown as they are
// (quotes, figures, lecture clips), joined by its own short sentences, each citing the sources it
// rests on; sources set side by side where they differ; pitfalls; recall prompts; the problems from
// easy to hard; and, for the Overview, a preview, a question to guess before the lecture and what to
// watch for. Code checks every citation, a second pass (another model family when the student's
// setting allows one) rejects any sentence its sources don't support, and the result is cached by
// its inputs, so a week renders again without the model. Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { shingleCache, shingleOverlap } from "./pairs.ts";
import { byPriority, type PageUnit } from "./pages.ts";
import type { AgentTask, Concept } from "./pipeline.ts";

/** Bumped when the prompt or the shape changes, so cached writing is made again. */
export const COMPOSE_VERSION = 1;

/** A claim in the model's words, with the sources it rests on (unit ids). */
export interface Said {
  text: string;
  cite: string[];
}

export type Block =
  | ({ t: "say" } & Said)
  | { t: "show"; id: string; why?: string }
  | ({ t: "compare"; ids: string[] } & Said)
  | ({ t: "pitfall" } & Said)
  | { t: "example"; id: string };

export interface Composed {
  concept: string;
  body: Block[];
  recall: (Said & { q: string })[];
  /** Problem unit ids, easiest first. */
  problems: string[];
  preview?: Said;
  prequestion?: Said & { q: string };
  watch?: Said;
}

export interface WeekComposed {
  summary?: Said;
  why?: Said;
  oneIdea?: Said;
}

// ── The evidence ────────────────────────────────────────────────────────────────────────────

const OUTSIDE = /(^|\/)(text ?books?|books?|readings?|references?)(\/|$)/i;

/** How a source is described to the model: whose words these are. */
export function sourceKind(u: PageUnit) {
  if (u.t !== undefined) return "the lecturer, in a recording (speech recognition)";
  if (OUTSIDE.test(u.sourcePath)) return "a textbook";
  if (u.sourceClass === "problem") return /past|exam|midterm|final/i.test(u.sourcePath) ? "a past paper" : "tutorial or assignment material";
  if (/summar/i.test(u.sourcePath)) return "the course's lecture summary";
  if (/recitation/i.test(u.sourcePath)) return "a recitation";
  return "the course's lecture notes or slides";
}

/**
 * Near-duplicates folded together: two lecture groups' copies of a slide, a summary repeating the
 * lecture, two books saying the same. The course's own material, then the fuller copy, represents
 * the group; the others are named under it ("also in …").
 */
export function clusterUnits(units: PageUnit[]): PageUnit[] {
  const sorted = [...units].sort((a, b) => byPriority(a, b) || b.quote.length - a.quote.length);
  const kept: PageUnit[] = [];
  // Each quote's shingles are worked out once, not once per pair compared.
  const sh = shingleCache();
  for (const u of sorted) {
    if (u.kind === "figure" || u.kind === "problem" || u.kind === "exercise" || u.quote.length < 60) {
      kept.push(u);
      continue;
    }
    const same = kept.find((k) => k.kind === u.kind && k.t === undefined === (u.t === undefined) && k.quote.length >= 60 && shingleOverlap(sh(k.quote), sh(u.quote)) >= 0.7);
    if (same) (same.alsoIn ??= []).push({ id: u.id, sourceId: u.sourceId, sourceName: u.sourceName, page: u.page, t: u.t });
    else kept.push({ ...u, alsoIn: undefined });
  }
  return kept;
}

const MAX_EVIDENCE = 36;
const QUOTE_CHARS = 1600;

interface Evidence {
  /** Short id → unit: s1… for sources, p1… for problems. */
  ids: Map<string, PageUnit>;
  json: unknown;
  /** Units not offered to the model (too many); they go under "More from your sources". */
  rest: PageUnit[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} …(cut)` : s);
const citeOf = (u: PageUnit) => (u.t !== undefined ? `${u.sourceName} at ${Math.floor(u.t / 60)}:${String(Math.floor(u.t % 60)).padStart(2, "0")}` : `${u.sourceName}${u.page ? `, p. ${u.page}` : ""}`);

/** One concept's sources, as the model sees them: course material first, every source taking turns. */
export function evidenceFor(c: Concept, units: PageUnit[], tree: Map<string, Concept>): Evidence {
  const ids = new Map<string, PageUnit>();
  const reps = clusterUnits(units.filter((u) => u.kind === "passage" || u.kind === "figure"));
  // Round robin over sources, in priority order, so one long set of slides can't take every place.
  const bySource = new Map<string, PageUnit[]>();
  for (const u of reps.sort(byPriority)) bySource.set(u.sourceId, [...(bySource.get(u.sourceId) ?? []), u]);
  const chosen: PageUnit[] = [];
  for (let i = 0; chosen.length < MAX_EVIDENCE; i++) {
    const next = [...bySource.values()].flatMap((g) => (g[i] ? [g[i]] : []));
    if (!next.length) break;
    chosen.push(...next.slice(0, MAX_EVIDENCE - chosen.length));
  }
  const rest = reps.filter((u) => !chosen.includes(u));
  const problems = units.filter((u) => (u.kind === "problem" || u.kind === "exercise") && u.concepts[0] === c.id);
  const sources = chosen.sort(byPriority).map((u, i) => {
    const id = `s${i + 1}`;
    ids.set(id, u);
    return {
      id, kind: u.kind === "figure" ? "figure" : u.t !== undefined ? "lecture clip" : "passage", from: sourceKind(u), cite: citeOf(u),
      ...(u.title ? { title: u.title } : {}), ...(u.role ? { role: u.role } : {}), ...(u.level ? { level: u.level } : {}),
      ...(u.concepts[0] !== c.id ? { mainly_about: u.concepts[0] } : {}),
      text: u.kind === "figure" ? `[a figure${u.quote ? `, captioned: ${u.quote}` : ""}]` : clip(u.quote, QUOTE_CHARS),
      ...(u.alsoIn?.length ? { also_in: u.alsoIn.map((a) => a.sourceName) } : {}),
    };
  });
  const probs = problems.map((u, i) => {
    const id = `p${i + 1}`;
    ids.set(id, u);
    return { id, title: u.title ?? "Problem", from: sourceKind(u), cite: citeOf(u), ...(u.pastYear ? { past_year: true } : {}), ...(u.marks ? { marks: u.marks } : {}), text: clip(u.quote, 900), ...(u.solution ? { solution: clip(u.solution, 900) } : {}) };
  });
  const parent = c.parent ? tree.get(c.parent) : undefined;
  const children = [...tree.values()].filter((x) => x.parent === c.id).map((x) => `${x.id} ${x.label}`);
  const linked = (c.related ?? []).map((id) => tree.get(id)).filter(Boolean).map((x) => `${x!.id} ${x!.label}`);
  return {
    ids,
    rest,
    json: { concept: c.id, label: c.label, ...(parent ? { part_of: `${parent.id} ${parent.label}` } : {}), ...(children.length ? { subtopics: children } : {}), ...(linked.length ? { linked } : {}), sources, problems: probs },
  };
}

// ── The prompts ─────────────────────────────────────────────────────────────────────────────

export function composePrompt(file: string) {
  return [
    "You are writing study pages for a university student in padSync, from their course's own sources. Each week has two pages:",
    "- the **Overview**, read *before* the lecture: it should make the student curious and tell them what to look out for;",
    "- the **Reference**, read *after*: one cohesive explanation of each concept that blends what every source offers, so the student understands it from more than one angle, recalls it and practises it.",
    "",
    `\`${file}\` has, per concept, its sources (\`s1\`, \`s2\`, … : passages quoted from the course's files, figures, lecture clips) and its problems (\`p1\`, …).`,
    "",
    "For each concept, write the Reference section as an ordered `body` of blocks:",
    '- `{"t":"show","id":"s3","why":"…"}`: a source, shown to the student exactly as it is. `why` (optional, at most 12 words) says what to notice in it.',
    '- `{"t":"say","text":"…","cite":["s3","s5"]}`: your own words, 1–3 sentences, that lead into a source, connect two, or explain a step in plainer language. Every `say` cites the sources that support everything in it.',
    '- `{"t":"compare","ids":["s2","s7"],"text":"…","cite":["s2","s7"]}`: two or three sources shown side by side, with how they differ (notation, rigour, angle, an example). Only where the difference helps understanding.',
    '- `{"t":"pitfall","text":"…","cite":["s4"]}`: a mistake students make here, or a distinction that trips them up, as the sources show it.',
    '- `{"t":"example","id":"p2"}`: a problem shown with its worked solution as an example inside the explanation (only one that has a `solution`).',
    "",
    "Shape the section so it reads well, not to a fixed template. Usually: why the idea matters or where it comes from → the course's own definition or statement → an intuition (from a different source or angle if there is one) → the formal version and how notation differs between sources → a worked example → pitfalls → how it links to the related concepts. Aim for 5–8 minutes of reading.",
    "- Show the sources rather than retelling them; your sentences are the thread between them.",
    "- Show each idea once: where sources say the same, show the clearest (the course's own first) and leave the rest out. Use the multiple sources for different angles, not repetition.",
    "- Then `recall`: 2–3 questions to answer with the page closed (explain why, give an example, state precisely), each with its `a` (answer) and `cite`.",
    "- Then `problems`: the problem ids not used as examples, easiest first.",
    "",
    "And for the Overview, before the lecture:",
    "- `preview`: two plain sentences: what the idea is about and why it is worth knowing, with no term the student hasn't met. `cite` the sources.",
    "- `prequestion`: one question the student can guess at before learning it (predict what happens, estimate, which of two statements is true), with its `a`. The answer must be in the sources; it is revealed in the Reference.",
    "- `watch`: one thing to look out for in the lecture (a subtle condition, a surprising step). `cite` the sources.",
    "",
    "Rules:",
    "- Everything you write must be supported by the sources you cite: no facts, examples or claims from elsewhere. If the sources are too thin for something, leave it out.",
    "- Where sources disagree on a definition, convention or assumption (what \"path\" allows, whether 0 is a natural number), the lecturer's own material decides (a recording, the lecture notes or slides, the lecture summary): use its convention in every `say`, `recall` and example, and add a `compare` block showing it beside the other source, saying how the assumptions differ. Tutorial and recitation material comes next; a textbook or outside reference last.",
    "- Maths in LaTeX inside \\( … \\) or \\[ … \\]; **bold** for terms being defined. Use the sources' notation (the lecturer's, where they differ).",
    "- Plain, direct sentences for a first-year student. No \"In this section\" or \"Let's\".",
    "",
    'Write `out/composed.json`: `{ "C5.1": { "body": [ … ], "recall": [ {"q":"…","a":"…","cite":["s2"]} ], "problems": ["p3","p1"], "preview": {"text":"…","cite":["s1"]}, "prequestion": {"q":"…","a":"…","cite":["s2"]}, "watch": {"text":"…","cite":["s4"]} }, … }`, one entry per concept in the file.',
  ].join("\n");
}

export function weekPrompt(file: string) {
  return [
    "You are writing the top of a university student's Overview page for one week, read *before* the lecture, in padSync.",
    `\`${file}\` has the week's concepts with their previews (already checked against the course's sources) and how they relate.`,
    "",
    "Write `out/week.json`:",
    '- `summary`: {"text","cite"}: one short paragraph (3–4 sentences): what this week is about and how its concepts fit together, as a story the student can follow.',
    '- `why`: {"text","cite"}: one or two sentences on why this week matters: what it lets the student do, or where it is used later, as the previews say.',
    '- `oneIdea`: {"text","cite"}: the single idea of the week in one sentence, for the review at the end of the Reference.',
    "`cite` lists the concept ids whose previews support the text. Use only what the previews say. Maths in LaTeX inside \\( … \\).",
  ].join("\n");
}

export function verifyPrompt(file: string) {
  return [
    "You check study material written for a university student against the sources it cites. Be strict: a wrong statement in study material is worse than a missing one.",
    `\`${file}\` lists claims. Each has its \`text\` and the full text of every source it \`cites\`.`,
    "Reject a claim if any part of it is not supported by its cited sources, is wrong, says more than they do (a stronger condition, a missing qualification, a different definition), takes a source out of context, or has a maths error. A question is fine if its answer is supported.",
    'Write `out/verdict.json`: `{ "reject": [ { "key": "…", "why": "…" } ] }`, with the key of every claim you reject (an empty list if all are fine).',
  ].join("\n");
}

/** How the check should use a sub-agent, when the student's setting allows one (docs/developer/09-chat-and-voice.md). */
export const VERIFY_RECIPE = [
  "## How to use sub-agents for this check",
  "Split the claims in two and give half to one sub-agent from a different model family than yours (passing the claims file), while you check the other half. Then check every claim either of you would reject yourself before rejecting it.",
  "If no sub-agent is available or it fails, check all the claims yourself.",
].join("\n");

// ── Checking what came back ─────────────────────────────────────────────────────────────────

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const cites = (v: unknown, ok: (id: string) => boolean) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && ok(x)))] : []);

/** One concept's writing, kept only where its citations are real; ids become unit ids. */
export function checkComposed(raw: unknown, concept: string, ev: Evidence, dropped: string[]): Composed {
  const r = (raw ?? {}) as Record<string, unknown>;
  const unit = (id: string) => ev.ids.get(id);
  const isSource = (id: string) => /^s\d+$/.test(id) && ev.ids.has(id);
  const said = (v: unknown, max = 700): Said | undefined => {
    const x = (v ?? {}) as Record<string, unknown>;
    const t = text(x.text, max);
    const c = cites(x.cite, isSource);
    if (!t) return undefined;
    if (!c.length) {
      dropped.push(`${concept}: "${t.slice(0, 60)}…" cites no source`);
      return undefined;
    }
    return { text: t, cite: c.map((id) => unit(id)!.id) };
  };
  const body: Block[] = [];
  const shown = new Set<string>();
  for (const b of Array.isArray(r.body) ? r.body : []) {
    const x = (b ?? {}) as Record<string, unknown>;
    if (x.t === "show" && typeof x.id === "string" && isSource(x.id) && !shown.has(x.id)) {
      shown.add(x.id);
      body.push({ t: "show", id: unit(x.id)!.id, ...(text(x.why, 120) ? { why: text(x.why, 120) } : {}) });
    } else if ((x.t === "say" || x.t === "pitfall") && said(x)) body.push({ t: x.t, ...said(x)! });
    else if (x.t === "compare") {
      const ids = cites(x.ids, isSource).filter((id) => !shown.has(id));
      const s = said(x);
      if (ids.length >= 2 && ids.length <= 3 && s && new Set(ids.map((id) => unit(id)!.sourceId)).size === ids.length) {
        ids.forEach((id) => shown.add(id));
        body.push({ t: "compare", ids: ids.map((id) => unit(id)!.id), ...s });
      }
    } else if (x.t === "example" && typeof x.id === "string" && /^p\d+$/.test(x.id) && unit(x.id)?.solution && !shown.has(x.id)) {
      shown.add(x.id);
      body.push({ t: "example", id: unit(x.id)!.id });
    }
  }
  const recall = (Array.isArray(r.recall) ? r.recall : []).flatMap((v) => {
    const x = (v ?? {}) as Record<string, unknown>;
    const q = text(x.q, 400);
    const s = said({ text: x.a, cite: x.cite }, 900);
    return q && s ? [{ q, ...s }] : [];
  }).slice(0, 4);
  const allProblems = [...ev.ids.entries()].filter(([id]) => id.startsWith("p")).map(([id]) => id);
  const ordered = cites(r.problems, (id) => allProblems.includes(id) && !shown.has(id));
  const problems = [...ordered, ...allProblems.filter((id) => !ordered.includes(id) && !shown.has(id))].map((id) => unit(id)!.id);
  const pre = (r.prequestion ?? {}) as Record<string, unknown>;
  const preQ = text(pre.q, 400);
  const preA = said({ text: pre.a, cite: pre.cite }, 700);
  return {
    concept, body, recall, problems,
    ...(said(r.preview, 500) ? { preview: said(r.preview, 500) } : {}),
    ...(preQ && preA ? { prequestion: { q: preQ, ...preA } } : {}),
    ...(said(r.watch, 300) ? { watch: said(r.watch, 300) } : {}),
  };
}

/** Every claim of the week's writing, keyed, with its cited sources' text, for the check. */
export function claimsOf(composed: Composed[], week: WeekComposed, units: Map<string, PageUnit>, previews: Map<string, string>) {
  const out: { key: string; text: string; cites: { source: string; text: string }[] }[] = [];
  const src = (id: string) => {
    const u = units.get(id);
    return u ? { source: `${u.sourceName}${u.page ? `, p. ${u.page}` : ""}`, text: u.kind === "figure" ? `[figure${u.quote ? `: ${u.quote}` : ""}${u.title ? `, ${u.title}` : ""}]` : u.quote + (u.solution ? `\n\nSolution: ${u.solution}` : "") } : null;
  };
  const add = (key: string, said: string, ids: string[]) => out.push({ key, text: said, cites: ids.map(src).filter((x): x is NonNullable<typeof x> => !!x) });
  for (const c of composed) {
    c.body.forEach((b, i) => {
      if (b.t === "say" || b.t === "pitfall" || b.t === "compare") add(`${c.concept}/body/${i}`, b.text, b.cite);
    });
    c.recall.forEach((r, i) => add(`${c.concept}/recall/${i}`, `Q: ${r.q}\nA: ${r.text}`, r.cite));
    if (c.preview) add(`${c.concept}/preview`, c.preview.text, c.preview.cite);
    if (c.prequestion) add(`${c.concept}/prequestion`, `Q: ${c.prequestion.q}\nA: ${c.prequestion.text}`, c.prequestion.cite);
    if (c.watch) add(`${c.concept}/watch`, c.watch.text, c.watch.cite);
  }
  for (const k of ["summary", "why", "oneIdea"] as const) {
    const s = week[k];
    if (s) out.push({ key: `week/${k}`, text: s.text, cites: s.cite.map((id) => ({ source: `preview of ${id}`, text: previews.get(id) ?? "" })) });
  }
  return out;
}

/** Removes what the check rejected; returns how many claims went. */
export function applyVerdict(composed: Composed[], week: WeekComposed, reject: Set<string>) {
  let n = 0;
  for (const c of composed) {
    const before = c.body.length;
    c.body = c.body.filter((b, i) => !reject.has(`${c.concept}/body/${i}`));
    n += before - c.body.length;
    const r = c.recall.length;
    c.recall = c.recall.filter((_, i) => !reject.has(`${c.concept}/recall/${i}`));
    n += r - c.recall.length;
    for (const k of ["preview", "prequestion", "watch"] as const) {
      if (c[k] && reject.has(`${c.concept}/${k}`)) {
        delete c[k];
        n++;
      }
    }
  }
  for (const k of ["summary", "why", "oneIdea"] as const) {
    if (week[k] && reject.has(`week/${k}`)) {
      delete week[k];
      n++;
    }
  }
  return n;
}

// ── Running it for a week ───────────────────────────────────────────────────────────────────

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);

async function readCache<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeCache(file: string, v: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(v));
  await rename(tmp, file);
}

export interface WeekWriting {
  composed: Map<string, Composed>;
  week: WeekComposed;
  /** Units the model wasn't shown, per concept (folded under "More from your sources"). */
  rest: Map<string, PageUnit[]>;
  /** Near-duplicates: unit id → the copies folded into it; their ids are left off the page. */
  alsoIn: Map<string, NonNullable<PageUnit["alsoIn"]>>;
}

/** A concept's checked writing if it is cached (another week's concept, for its refresh question). */
export async function cachedComposed(c: Concept, units: PageUnit[], tree: Map<string, Concept>, cacheDir: string): Promise<Composed | null> {
  if (!units.some((u) => u.kind === "passage" || u.kind === "figure")) return null;
  return readCache<Composed>(join(cacheDir, "compose", `${hash([COMPOSE_VERSION, evidenceFor(c, units, tree).json])}.json`));
}

/** Concepts per call: small ones share one, so a week is a few calls, not one per concept. */
const BATCH_CHARS = 70_000;

/**
 * Writes (or reads from the cache) the week's study material: each concept, the week's top, then
 * the check. A concept whose writing fails is left out (its page shows the sources as they are).
 */
export async function writeWeek(o: {
  concepts: Concept[];
  tree: Map<string, Concept>;
  units: (id: string) => PageUnit[];
  agent: AgentTask;
  cacheDir: string;
  progress: (s: string) => void;
  warnings: string[];
  label: string;
}): Promise<WeekWriting> {
  const composed = new Map<string, Composed>();
  const rest = new Map<string, PageUnit[]>();
  const alsoIn = new Map<string, NonNullable<PageUnit["alsoIn"]>>();
  const byId = new Map<string, PageUnit>();
  const todo: { c: Concept; ev: Evidence; key: string }[] = [];
  for (const c of o.concepts) {
    const units = o.units(c.id);
    for (const u of units) byId.set(u.id, u);
    if (!units.some((u) => u.kind === "passage" || u.kind === "figure")) continue;
    const ev = evidenceFor(c, units, o.tree);
    rest.set(c.id, ev.rest);
    for (const u of [...ev.ids.values(), ...ev.rest]) if (u.alsoIn?.length) alsoIn.set(u.id, u.alsoIn);
    const key = hash([COMPOSE_VERSION, ev.json]);
    const cached = await readCache<Composed>(join(o.cacheDir, "compose", `${key}.json`));
    if (cached) composed.set(c.id, cached);
    else todo.push({ c, ev, key });
  }
  // The model's writing, a few concepts per call.
  const fresh: { c: Concept; key: string; composed: Composed }[] = [];
  const dropped: string[] = [];
  const batches: (typeof todo)[] = [];
  for (const t of todo) {
    const size = JSON.stringify(t.ev.json).length;
    const last = batches.at(-1);
    if (last && last.length < 4 && last.reduce((n, x) => n + JSON.stringify(x.ev.json).length, 0) + size <= BATCH_CHARS) last.push(t);
    else batches.push([t]);
  }
  for (const [i, batch] of batches.entries()) {
    o.progress(`${o.label}: writing ${batch.map((t) => t.c.id).join(", ")}${batches.length > 1 ? ` (${i + 1}/${batches.length})` : ""}`);
    try {
      const raw = (await o.agent({
        label: `write ${batch.map((t) => t.c.id).join(", ")}`,
        files: { "concepts.json": JSON.stringify(batch.map((t) => t.ev.json), null, 1) },
        outFile: "composed.json",
        prompt: (dir) => composePrompt(join(dir, "concepts.json")),
      })) as Record<string, unknown> | null;
      for (const t of batch) {
        const c = checkComposed(raw?.[t.c.id], t.c.id, t.ev, dropped);
        if (c.body.some((b) => b.t === "show" || b.t === "compare")) fresh.push({ c: t.c, key: t.key, composed: c });
        else o.warnings.push(`${t.c.id}: the written section showed no sources, so its sources are shown as they are`);
      }
    } catch (e) {
      o.warnings.push(`${batch.map((t) => t.c.id).join(", ")}: not written (${(e as Error).message}); the sources are shown as they are`);
    }
  }
  if (dropped.length) o.warnings.push(`${dropped.length} written sentence${dropped.length === 1 ? "" : "s"} cited no source and were left out`);

  // The week's top, from the previews (only when something was written afresh, or nothing is cached).
  const previews = new Map<string, string>();
  for (const c of o.concepts) {
    const p = (fresh.find((f) => f.c.id === c.id)?.composed ?? composed.get(c.id))?.preview?.text;
    if (p) previews.set(c.id, p);
  }
  const weekInput = { concepts: o.concepts.filter((c) => previews.has(c.id)).map((c) => ({ id: c.id, label: c.label, ...(c.parent ? { part_of: c.parent } : {}), preview: previews.get(c.id) })) };
  const weekKey = hash([COMPOSE_VERSION, "week", weekInput]);
  let week = (await readCache<WeekComposed>(join(o.cacheDir, "compose", `week-${weekKey}.json`))) ?? null;
  const weekFresh = !week && weekInput.concepts.length > 0;
  if (weekFresh) {
    try {
      const raw = (await o.agent({ label: "write the week's summary", files: { "week.json": JSON.stringify(weekInput, null, 1) }, outFile: "week.json", prompt: (dir) => weekPrompt(join(dir, "week.json")) })) as Record<string, unknown> | null;
      const ok = (id: string) => previews.has(id);
      const said = (v: unknown, max: number): Said | undefined => {
        const x = (v ?? {}) as Record<string, unknown>;
        const t = text(x.text, max);
        const c = cites(x.cite, ok);
        return t && c.length ? { text: t, cite: c } : undefined;
      };
      week = { ...(said(raw?.summary, 900) ? { summary: said(raw?.summary, 900) } : {}), ...(said(raw?.why, 500) ? { why: said(raw?.why, 500) } : {}), ...(said(raw?.oneIdea, 300) ? { oneIdea: said(raw?.oneIdea, 300) } : {}) };
    } catch (e) {
      o.warnings.push(`${o.label}: no summary (${(e as Error).message})`);
      week = {};
    }
  }
  week ??= {};

  // The check, over everything written afresh.
  const toCheck = fresh.map((f) => f.composed);
  if (toCheck.length || weekFresh) {
    const claims = claimsOf(toCheck, weekFresh ? week : {}, byId, previews);
    if (claims.length) {
      o.progress(`${o.label}: checking ${claims.length} written claims against their sources`);
      try {
        const raw = (await o.agent({ label: "check the written claims", files: { "claims.json": JSON.stringify(claims, null, 1) }, outFile: "verdict.json", recipe: VERIFY_RECIPE, prompt: (dir) => verifyPrompt(join(dir, "claims.json")) })) as { reject?: unknown } | null;
        if (!raw || !Array.isArray(raw.reject)) throw new Error("no verdict");
        const reject = new Set(raw.reject.flatMap((r) => (typeof (r as { key?: unknown })?.key === "string" ? [(r as { key: string }).key] : [])));
        const n = applyVerdict(toCheck, weekFresh ? week : {}, reject);
        if (n) o.warnings.push(`${o.label}: ${n} written claim${n === 1 ? "" : "s"} failed the check against the sources and ${n === 1 ? "was" : "were"} left out`);
      } catch (e) {
        // Unchecked writing isn't shown or cached: the sources are shown as they are instead.
        o.warnings.push(`${o.label}: the written material couldn't be checked (${(e as Error).message}), so it is left out this time`);
        return { composed, week: {}, rest, alsoIn };
      }
    }
  }
  for (const f of fresh) {
    composed.set(f.c.id, f.composed);
    await writeCache(join(o.cacheDir, "compose", `${f.key}.json`), f.composed);
  }
  if (weekFresh) await writeCache(join(o.cacheDir, "compose", `week-${weekKey}.json`), week);
  return { composed, week, rest, alsoIn };
}
