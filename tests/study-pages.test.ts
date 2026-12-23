// What went wrong on a real week (LinAlg week 1, 25 slides under one topic): the Overview described
// only the last slide, headings and code came out as raw Markdown, every picture was dropped for
// size, and the check questions repeated themselves.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendBlocks, checkComposed, composePrompt, evidenceFor, wholeText, writeWeek, type Composed } from "../bridge/compose";
import { cutKey, inline, markdown, overviewPage, referencePage, type PageContext, type PageUnit } from "../bridge/pages";
import { conceptReport } from "../bridge/report";
import { BREAKDOWN_VERSION, runPipeline, writeJson, type AgentTask, type PipelineSource } from "../bridge/pipeline";

const IMG = "data:image/jpeg;base64,AAAA";
const slide = (page: number, over: Partial<PageUnit> = {}): PageUnit => ({
  id: `u${page}`, kind: "figure", concepts: ["C1"], quote: "", page, visual: "page", image: IMG,
  sourceId: "deck", sourceName: "Chapter 1.pdf", sourcePath: "Chapter 1.pdf", sourceClass: "readable", ...over,
});
const topic = { id: "C1", label: "Vectors", week: 1 };
const tree = new Map([[topic.id, topic]]);
const said = (text: string, ...cite: string[]) => ({ text, cite });
const context = (composed: Composed, units: PageUnit[], over: Partial<PageContext> = {}): PageContext => ({
  course: "LinAlg", week: 1, concepts: [topic], tree, units: new Map([["C1", units]]), byId: new Map(units.map((u) => [u.id, u])),
  writing: { composed: new Map([["C1", composed]]), week: {}, rest: new Map(), alsoIn: new Map() }, ...over,
});
const written = (body: Composed["body"], over: Partial<Composed> = {}): Composed => ({ concept: "C1", body, recall: [], problems: [], ...over });

describe("a topic written in parts", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "padsync-parts-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const units = Array.from({ length: 25 }, (_, i) => slide(i + 1));
  const options = (agent: AgentTask) => ({
    teaching: "learning" as const, concepts: [topic], tree, units: () => units, cacheDir: root, label: "Week 1",
    progress: () => {}, warnings: [] as string[], inspect: async () => Buffer.from("page"), agent, writers: 1,
  });
  const writer = () => vi.fn(async (task: Parameters<AgentTask>[0]) => {
    if (task.phase === "summary") return { summary: { text: "The week.", cite: ["C1"] } };
    const [row] = JSON.parse(String(task.files["concepts.json"]));
    const id = row.sources[0].id;
    const n = row.part[0];
    return { C1: {
      body: [{ t: "say", text: `Lesson ${n}.`, cite: [id] }],
      recall: [{ q: `Why ${n}a?`, a: `Because ${n}a.`, cite: [id] }, { q: `Why ${n}b?`, a: `Because ${n}b.`, cite: [id] }],
      preview: { text: `Preview ${n}.`, cite: [id] }, prequestion: { q: `Guess ${n}?`, a: `Answer ${n}.`, cite: [id] },
      watch: { text: `Watch ${n}.`, cite: [id] },
    } };
  });

  it("keeps every part's preview, guesses and questions, and shares the pages out evenly", async () => {
    const agent = writer();
    const c = (await writeWeek(options(agent as AgentTask))).composed.get("C1")!;
    const writes = agent.mock.calls.map(([t]) => t).filter((t) => t.phase === "write");
    expect(writes.map((t) => t.images!.length)).toEqual([8, 9, 8]);
    expect(c.preview).toEqual({ text: "Preview 1. Preview 2. Preview 3.", cite: ["u1", "u9", "u18"] });
    expect([c.prequestion?.q, ...c.guesses!.map((g) => g.q)]).toEqual(["Guess 1?", "Guess 2?", "Guess 3?"]);
    expect(c.watch?.text).toBe("Watch 1. Watch 2. Watch 3.");
    expect(c.recall.map((r) => r.q)).toEqual(["Why 1a?", "Why 1b?", "Why 2a?", "Why 2b?", "Why 3a?", "Why 3b?"]);
    // The week's summary is written from the previews, so it hears about all three.
    const summary = agent.mock.calls.map(([t]) => t).find((t) => t.phase === "summary")!;
    expect(String(summary.files["week.json"])).toContain("Preview 1. Preview 2. Preview 3.");
  });

  it("writes a section that lost its earlier previews once more, but not in a run that only reads the cache", async () => {
    const agent = writer();
    await writeWeek(options(agent as AgentTask));
    const calls = agent.mock.calls.length;
    await writeWeek(options(agent as AgentTask));
    expect(agent).toHaveBeenCalledTimes(calls);
    // As the old join left it: no count of parts.
    for (const dir of ["compose", "sections"]) for (const f of await readdir(join(root, dir))) {
      if (!f.endsWith(".json") || f.startsWith("week-")) continue;
      const v = JSON.parse(await readFile(join(root, dir, f), "utf8"));
      delete (v.section ?? v).parts;
      await writeFile(join(root, dir, f), JSON.stringify(v));
    }
    await writeWeek({ ...options(agent as AgentTask), cacheOnly: true });
    expect(agent).toHaveBeenCalledTimes(calls);
    const c = (await writeWeek(options(agent as AgentTask))).composed.get("C1")!;
    expect(agent.mock.calls.length).toBeGreaterThan(calls);
    expect(c.parts).toBe(3);
    expect(c.body).toHaveLength(3);
  });

  it("takes questions from the whole of a very long section, not only its end", () => {
    const part = (n: number) => written([], { recall: [1, 2].map((k) => ({ q: `${n}.${k}`, ...said("a", "u1") })), prequestion: { q: `g${n}`, ...said("a", "u1") } });
    const c = [2, 3, 4, 5, 6].reduce((keep, n) => appendBlocks(keep, part(n)), part(1));
    expect(c.recall).toHaveLength(8);
    expect(c.recall[0].q).toBe("1.1");
    expect(c.recall.some((r) => r.q.startsWith("6."))).toBe(true);
    expect([c.prequestion, ...c.guesses!]).toHaveLength(3);
  });
});

describe("the writing's Markdown", () => {
  it("renders headings, lists and code instead of their marks", () => {
    const units = [slide(13)];
    const { html } = referencePage(context(written([
      { t: "say", ...said("### Linear combinations\nHow can you build a new vector?", "u13") },
      { t: "say", origin: "derived", ...said("### Pythagoras\n\nExpand the square.", "u13") },
      { t: "say", ...said("From highest to lowest\n\n1. Parentheses `()`\n2. Exponentiation `^`", "u13") },
      { t: "say", origin: "generated", ...said("Split it.\n\n```matlab\ntotal = 10 + ...\n        40 <= 50\n```", "u13") },
    ]), units));
    expect(html).toContain("<h4>Linear combinations</h4><p>How can you build a new vector? <span class=\"refs\">");
    expect(html).toContain("<h4>Pythagoras</h4><p>AI derivation · Expand the square.");
    expect(html).toContain("<ol><li>Parentheses <code>()</code></li><li>Exponentiation <code>^</code></li></ol><p><span class=\"refs\">Chapter 1.pdf, p. 13</span></p>");
    expect(html).toContain("<pre><code>total = 10 + ...\n        40 &lt;= 50</code></pre>");
    expect(html.slice(html.indexOf("<body>"))).not.toMatch(/###|```/);
  });

  it("lets bold run across a formula and keeps a formula set over several lines whole", () => {
    expect(inline("**Extending to \\(\\mathbb R^n\\).** Then *so* `a*b*c`")).toBe("<strong>Extending to \\(\\mathbb R^n\\).</strong> Then <em>so</em> <code>a*b*c</code>");
    expect(inline("\\(a*b\\) and \\(c*d\\)")).toBe("\\(a*b\\) and \\(c*d\\)");
    expect(markdown("So\n\\[\\begin{aligned}x\n- y\n&=1\\end{aligned}\\]\nholds.")).toBe("<p>So \\[\\begin{aligned}x - y &amp;=1\\end{aligned}\\] holds.</p>");
  });

  it("names a file once with all the pages a claim cites", () => {
    const units = [slide(20), slide(17), slide(18), slide(3, { id: "other", sourceName: "Notes.pdf", sourcePath: "Notes.pdf", sourceId: "notes" })];
    const { html, sections } = referencePage(context(written([{ t: "say", ...said("Neither needs orthogonality.", "u20", "u17", "other", "u18") }]), units));
    expect(html).toContain('<span class="refs">Chapter 1.pdf, p. 17, 18, 20; Notes.pdf, p. 3</span>');
    expect(JSON.stringify(sections[0].semantic)).toContain('"refs":["Chapter 1.pdf, p. 20","Chapter 1.pdf, p. 17","Notes.pdf, p. 3","Chapter 1.pdf, p. 18"]');
  });
});

describe("a long explanation", () => {
  const ev = evidenceFor(topic, [slide(19)], tree);
  const proof = `**Theorem 1.2.8.** ${"The angle satisfies \\(\\cos\\theta = \\frac{u\\cdot v}{\\|u\\|\\|v\\|}\\). ".repeat(20)}`.trim();

  it("keeps a theorem whole with its proof", () => {
    expect(proof.length).toBeGreaterThan(1100);
    expect(checkComposed({ body: [{ t: "say", text: proof, cite: ["s1"] }] }, "C1", ev, [], "learning").body).toEqual([{ t: "say", text: proof, cite: ["u19"] }]);
  });

  it("never ends inside a formula or a code block", () => {
    const cut = wholeText(`First. Then \\[a = 1. b = 2. ${"x + ".repeat(20)}\\] ends.`, 60);
    expect(cut).toBe("First.");
    expect(wholeText("Run\n\n```\na. b\nc. d and more\n```", 20)).toBe("Run");
    expect(wholeText("x".repeat(50), 20)).toBeUndefined();
  });
});

it("ends a long line to watch for at a sentence, not mid-word", () => {
  const ev = evidenceFor(topic, [slide(19)], tree);
  const c = checkComposed({ body: [], watch: { text: `Orthogonality needs no angle. ${"It includes zero vectors ".repeat(30)}`, cite: ["s1"] } }, "C1", ev, [], "learning");
  expect(c.watch?.text).toBe("Orthogonality needs no angle.");
});

describe("drawings from whole pages", () => {
  const ev = evidenceFor(topic, [slide(7), slide(8), slide(9, { visual: "answer" })], tree);
  const idOf = (page: number) => [...ev.ids].find(([, u]) => u.page === page)![0];
  const check = (body: unknown[], teaching: "learning" | undefined = "learning") => checkComposed({ body }, "C1", ev, [], teaching).body;

  it("takes a crop with a little air, falls back to the page, and never shows an answer sheet", () => {
    expect(check([{ t: "show", id: idOf(7), crop: [0.3, 0.7, 0.7, 0.9] }])).toEqual([{ t: "show", id: "u7", crop: [0.29, 0.69, 0.71, 0.91] }]);
    for (const crop of [undefined, "all", [0.5, 0.5, 0.4, 0.6], [0, 0, 1, 40], [0.1, 0.1, 0.12, 0.9]]) expect(check([{ t: "show", id: idOf(7), crop }])).toEqual([{ t: "show", id: "u7" }]);
    expect(check([{ t: "show", id: idOf(7), crop: [0.1, 0.1, 0.4, 0.4] }, { t: "show", id: idOf(7), crop: [0.6, 0.6, 0.9, 0.9] }])).toHaveLength(2);
    expect(check([{ t: "show", id: idOf(9) }])).toEqual([]);
    expect(check([{ t: "show", id: idOf(7) }, { t: "show", id: idOf(7) }])).toHaveLength(1);
    expect(checkComposed({ body: [{ t: "show", id: idOf(7) }] }, "C1", ev, []).body).toEqual([]);
  });

  it("sits beside the explanation on the Reference and opens the topic on the Overview", () => {
    const crop = [0.28, 0.68, 0.72, 0.92];
    const c = written([{ t: "say", ...said("Follow v, then w.", "u7") }, { t: "show", id: "u7", crop }], { preview: said("Arrows add.", "u7") });
    const ctx = context(c, [slide(7)], { cutouts: new Map([[cutKey("u7", crop), "data:image/jpeg;base64,CUTS"]]) });
    for (const { html } of [referencePage(ctx), overviewPage(ctx)]) {
      expect(html).toContain('src="data:image/jpeg;base64,CUTS"');
      expect(html).not.toContain(IMG);
    }
  });

  it("names a drawing it has no room for, and lists only the pages the explanation left out", () => {
    const units = [slide(1), slide(7), slide(8)];
    const c = written([{ t: "say", ...said("Follow v, then w.", "u7", "u8") }, { t: "show", id: "u7" }, { t: "show", id: "u8" }]);
    const few = referencePage(context(c, units, { drawings: 1 })).html;
    expect(few.match(/<img/g)).toHaveLength(1);
    expect(few).toContain("See the original: Chapter 1.pdf, p. 8");
    const none = referencePage(context(c, units, { pictures: false })).html;
    expect(none).not.toContain("<img");
    const more = none.slice(none.indexOf('<details class="more">'));
    expect(more).toContain("More from your sources (1)");
    expect(more).toContain("See the original: Chapter 1.pdf, p. 1");
  });
});

it("asks for one sitting's worth: a few chosen questions, and every one from a question sheet", () => {
  const prompt = composePrompt("concepts.json", "learning", false, false, true);
  expect(prompt).toContain("at most 6 questions for a concept");
  expect(prompt).toContain("never a list to work through");
  expect(prompt).toContain('every distinct exercise on a page whose material is "question"');
});

it("doesn't ask for the same answer twice", () => {
  const { html } = referencePage(context(written([{ t: "say", ...said("MATLAB calls it `ans`.", "u2") }], {
    prequestion: { q: "What name does MATLAB give its default variable?", ...said("`ans`.", "u2") },
    recall: [{ q: "What is the name of MATLAB's default variable?", ...said("`ans`", "u2") }, { q: "When is it overwritten?", ...said("By the next unassigned result.", "u2") }],
  }), [slide(2)]));
  expect(html).toContain("What name does MATLAB give");
  expect(html).not.toContain("What is the name of MATLAB");
  expect(html).toContain("When is it overwritten?");
});

it("doesn't claim that pages read as originals lack a definition or an example", () => {
  const units = [slide(25)];
  const near: never[] = [];
  const byId = new Map(units.map((u) => [u.id, u]));
  expect(conceptReport(topic, { composed: written([]), units, byId, near }).missing).toEqual([]);
  const passage = slide(1, { kind: "passage", visual: undefined, quote: "Words." });
  expect(conceptReport(topic, { composed: written([]), units: [passage], byId, near }).missing).toContain("definition");
});

describe("the Overview on a day without time for it", () => {
  const concepts = [topic, { id: "C1.1", label: "Lines", parent: "C1", week: 1 }, { id: "C2", label: "MATLAB", week: 1 }];
  const guess = (q: string) => ({ q, ...said("a", "u1") });
  const page = (writing: [string, Composed][]) => overviewPage({
    ...context(written([]), [slide(1)]), concepts, tree: new Map(concepts.map((c) => [c.id, c])),
    writing: { composed: new Map(writing), week: { summary: said("The week.", "C1") }, rest: new Map(), alsoIn: new Map() },
  }).html;

  it("offers three guesses that touch every topic, right after the summary", () => {
    const html = page([
      ["C1", written([], { prequestion: guess("V1?"), guesses: [guess("V2?")] })],
      ["C1.1", { ...written([], { prequestion: guess("L1?") }), concept: "C1.1" }],
      ["C2", { ...written([], { prequestion: guess("M1?") }), concept: "C2" }],
    ]);
    const quick = html.slice(html.indexOf("Short on time?"), html.indexOf('<figure class="map"'));
    expect([...quick.matchAll(/<p class="q">([^<]+)</g)].map((m) => m[1])).toEqual(["V1?", "M1?", "V2?"]);
    expect(html.indexOf("The week.")).toBeLessThan(html.indexOf("Short on time?"));
  });

  it("is left out when the week has no more than that to guess", () => {
    expect(page([["C1", written([], { prequestion: guess("V1?") })]])).not.toContain("Short on time?");
  });
});

it("asks for drawings, worked examples and guesses worth making", () => {
  const prompt = composePrompt("concepts.json", "learning", false, false, true);
  for (const words of ['"crop":[left,top,right,bottom]', '"part":"2 of 3"', "work one example with numbers", "Never ask one that its heading, preview or watch line answers"]) expect(prompt).toContain(words);
  expect(composePrompt("concepts.json", undefined)).not.toContain('"crop"');
});

it("cuts a heavy deck's drawings out sharply once, and keeps them on the page", async () => {
  const root = await mkdtemp(join(tmpdir(), "padsync-deck-"));
  try {
    const folder = join(root, "LinAlg");
    const work = join(folder, ".padsync");
    await mkdir(join(work, "figures"), { recursive: true });
    await writeFile(join(folder, "Chapter 1.pdf"), "deck");
    const fingerprint = createHash("sha256").update("deck").digest("hex");
    const source: PipelineSource = { id: "deck", name: "Chapter 1.pdf", path: "Chapter 1.pdf", class: "readable", state: "processed", processed: fingerprint, fingerprint, modifiedAt: 1 };
    // 25 slides of 100 KB: whole, they are over the page budget (1.8 MB) before a word is written.
    const units = Array.from({ length: 25 }, (_, i) => ({ id: `u${i + 1}`, kind: "figure" as const, quote: "", page: i + 1, concepts: ["C1"], visual: "page" as const, image: `${fingerprint.slice(0, 16)}-v${i + 1}.jpg` }));
    for (const u of units) await writeFile(join(work, "figures", u.image), Buffer.alloc(100_000, u.page));
    await writeJson(join(work, "units", `${fingerprint}.json`), { version: BREAKDOWN_VERSION, fingerprint, units, events: [], dropped: [], at: 1 });
    const agent = (async (task) => {
      if (task.phase === "summary") return { summary: { text: "The week.", cite: ["C1"] } };
      const [row] = JSON.parse(String(task.files["concepts.json"]));
      const id = row.sources[1].id;
      return { C1: { body: [{ t: "say", text: "Follow v, then w.", cite: [id] }, { t: "show", id, crop: [0.3, 0.7, 0.7, 0.9] }], preview: { text: `Part ${row.part}.`, cite: [id] } } };
    }) as AgentTask;
    const pdfPages = vi.fn(async (_file: string, pages: number[]) => Object.fromEntries(pages.map((n) => [`page-${n}.jpg`, Buffer.from(`sharp ${n}`)])));
    const ink = vi.fn(async (data: object) => (data as { crops: { image: string; rect: number[] }[] }).crops.map((c) => {
      expect(c.rect).toEqual([0.29, 0.69, 0.71, 0.91]);
      return Buffer.from(`cut from ${Buffer.from(c.image, "base64")}`).toString("base64");
    }));
    const request = { version: 3, course: "LinAlg", step: "pages", teaching: "learning", commentary: true, weeksToRender: [1], sources: [source], weeks: [{ n: 1 }], concepts: [topic] };
    const deps = { root, progress: () => {}, agent, pdfPages, ink: ink as never, extract: async () => { throw new Error("already read"); } };
    for (let run = 0; run < 2; run++) {
      const r = await runPipeline(request, deps);
      expect(r.warnings.join(" ")).not.toContain("too big");
      const [reference, overview] = r.pages;
      for (const n of [2, 10, 19]) expect(reference.html).toContain(Buffer.from(`cut from sharp ${n}`).toString("base64"));
      expect(reference.html.match(/<img/g)).toHaveLength(3);
      expect(overview.html.match(/<img/g)).toHaveLength(1);
      expect(overview.html).toContain("Part 1 of 3. Part 2 of 3. Part 3 of 3.");
    }
    expect(ink).toHaveBeenCalledTimes(1);
    expect(pdfPages.mock.calls.map(([, pages, side]: unknown[]) => [pages, side])).toEqual([[[2, 10, 19], 2400]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("a hint before each solution", () => {
  const problemUnit = slide(3, { kind: "problem", visual: undefined, image: undefined, quote: "Find the angle between u and v.", solution: "cos θ = 0, so 90°.", title: "Discussion 1" });
  it("is kept for a worked question and a problem that has a solution, and folds above the answer", () => {
    const evidence = evidenceFor(topic, [slide(2), problemUnit], tree);
    const c = checkComposed({
      body: [{ t: "say", origin: "derived", question: "Is (1,2) orthogonal to (2,-1)?", hint: "What must the dot product be?", text: "Yes: it is 0.", cite: ["s1"] },
        { t: "say", text: "No question here.", hint: "Dropped.", cite: ["s1"] }],
      problems: ["p1"], hints: { p1: "Start from the dot product formula.", p9: "Nothing to hint at." },
    }, "C1", evidence, [], "learning");
    expect(c.body.map((b) => ("hint" in b ? b.hint : undefined))).toEqual(["What must the dot product be?", undefined]);
    expect(c.hints).toEqual({ u3: "Start from the dot product formula." });
    const { html } = referencePage(context(c, [slide(2), problemUnit]));
    const at = (words: string) => html.indexOf(words);
    expect(at("What must the dot product be?")).toBeGreaterThan(at("Is (1,2) orthogonal"));
    expect(at("What must the dot product be?")).toBeLessThan(at("Yes: it is 0."));
    expect(at("Start from the dot product formula.")).toBeLessThan(at("cos θ = 0"));
    expect(html.match(/<details class="hint"/g)).toHaveLength(2);
    // Folded: opening the hint never opens the answer.
    expect(html).not.toMatch(/<details class="hint"[^>]* open/);
  });

  it("is asked for in the writing, and how the student is assessed goes with every topic", () => {
    expect(composePrompt("concepts.json", "learning", false, false, true)).toContain('also needs a "hint"');
    expect(JSON.stringify(evidenceFor(topic, [slide(2)], tree, undefined, undefined, "Finals on paper").json)).toContain("Finals on paper");
  });
});
