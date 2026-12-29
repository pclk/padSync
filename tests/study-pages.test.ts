// What went wrong on a real week (LinAlg week 1, 25 slides under one topic): the Overview described
// only the last slide, headings and code came out as raw Markdown, every picture was dropped for
// size, and the check questions repeated themselves.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendBlocks, checkComposed, claimsOf, composePrompt, evidenceFor, forYouPrompt, text, wholeText, WORK_EXAMPLES, writeWeek, type Composed } from "../bridge/compose";
import { cutParts, headings, slideResults, slideTitle } from "../bridge/parts";
import { cutKey, inline, markdown, overviewPage, paragraphs, referencePage, type PageContext, type PageUnit } from "../bridge/pages";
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

  it("deals a long lecture out in its own order, each topic only where it has slides", async () => {
    // A real one (LinAlg week 2): the slide defining a linear equation went to the last of three calls, and
    // the first two, asked about it from slides on row reduction, said the lecture never defined it.
    const define = { id: "C2", label: "Linear equations", week: 1, parent: "C1" };
    const deck = Array.from({ length: 26 }, (_, i) => slide(i + 1, i === 1 || i === 2 ? { concepts: ["C2"] } : {}));
    const own = (id: string) => deck.filter((u) => u.concepts[0] === id);
    const given: Record<string, { pages: string[]; part?: string; update?: boolean }>[] = [];
    const agent: AgentTask = async (task) => {
      if (task.phase !== "write") return {};
      const names = Object.keys(task.files).filter((f) => f.endsWith(".jpg"));
      const manifest = JSON.parse(String(task.files["pages.json"])) as { source: string }[];
      expect(names).toHaveLength(manifest.length);
      const rows = JSON.parse(String(task.files["concepts.json"])) as { concept: string; part?: string; update?: boolean; sources: { id: string; pageIndex: number }[] }[];
      const page = (n: number) => manifest[n - 1].source.replace(/.*p\. /, "");
      given.push(Object.fromEntries(rows.map((r) => [r.concept, { pages: r.sources.map((x) => page(x.pageIndex)), part: r.part, update: r.update }])));
      return Object.fromEntries(rows.map((r) => [r.concept, { body: r.sources.map((x) => ({ t: "say", text: `Slide ${page(x.pageIndex)}.`, cite: [x.id] })) }]));
    };
    const all = new Map([[topic.id, topic], [define.id, define]]);
    const o = { ...options(agent), concepts: [topic, define], tree: all, units: own, nearby: new Map([["C2", deck.slice(18, 22)]]) };
    const w = await writeWeek(o);
    expect(given.map((g) => Object.keys(g))).toEqual([["C1", "C2"], ["C1"], ["C1"]]);
    expect(given[0].C2).toEqual({ pages: ["2", "3"], part: undefined, update: undefined });
    expect(given.map((g) => g.C1.part)).toEqual(["1 of 3", "2 of 3", "3 of 3"]);
    expect(given.flatMap((g) => g.C1.pages)).toEqual(own("C1").map((u) => String(u.page)));
    // One joined out of order before this was fixed is written once more, and then kept.
    for (const dir of ["compose", "sections"]) for (const f of await readdir(join(root, dir))) {
      if (!f.endsWith(".json") || f.startsWith("week-")) continue;
      const v = JSON.parse(await readFile(join(root, dir, f), "utf8"));
      const c = (v.section ?? v) as Composed;
      delete c.inOrder;
      if (c.concept === "C1") c.body.reverse();
      await writeFile(join(root, dir, f), JSON.stringify(v));
    }
    // Until that succeeds, what was there stays on the page.
    const failed: string[] = [];
    const kept = await writeWeek({ ...o, warnings: failed, agent: async (task) => { if (/C1/.test(task.label)) throw new Error("usage limit"); return {}; } });
    expect(kept.composed.get("C1")?.body).toEqual(w.composed.get("C1")?.body.toReversed());
    expect(failed.join()).toMatch(/usage limit\); the earlier writing is kept/);
    given.length = 0;
    const again = (await writeWeek(o)).composed.get("C1");
    // On its own it has 24 pages, so two calls.
    expect(given.flatMap((g) => Object.keys(g))).toEqual(["C1", "C1"]);
    expect(again?.body).toEqual(w.composed.get("C1")?.body);
    await writeWeek(o);
    expect(given).toHaveLength(2);
  });

  it("cuts a long lecture between ideas, and tells each part what the others teach", async () => {
    const titles = ["2.1 Linear Systems", "Two Unknowns", "Three Unknowns", "Number of Solutions", "Augmented Matrix", "Elementary Row Operations", "Example 6 (continued)", "Example 6 (continued)", "Example 6 (continued)", "Discussion",
      "2.2 Row Reduction", "Reduced Row Echelon Form", "Example 1", "Example 4", "Why It Works", "Steps", "Gauss–Jordan", "Two Facts", "Example 5", "Example 5 (continued)", "Example 5 (continued)", "Example 5 (continued)", "Back Substitution", "Example 6 (continued)", "Example 6 (continued)"];
    // Even parts would be 8, 9 and 8, the first ending inside Example 6.
    expect(cutParts(titles, 12)).toEqual([10, 7, 8]);
    expect(cutParts(titles.map(() => undefined), 12)).toEqual([8, 9, 8]);
    // 24 pages fill two parts exactly. One more is used only when they would split an example.
    const ideas = Array.from({ length: 24 }, (_, i) => `Idea ${"abcdefghijklmnopqrstuvwx"[i]}`);
    expect(cutParts(ideas, 12)).toEqual([12, 12]);
    const split = ideas.with(11, "Example 5").with(12, "Example 5 (continued)");
    const parts = cutParts(split, 12);
    expect(parts).toHaveLength(3);
    expect([parts[0], parts[0] + parts[1]]).not.toContain(12);
    const agent = writer();
    await writeWeek({ ...options(agent as AgentTask), pageTitle: async (u) => titles[u.page! - 1] });
    const rows = agent.mock.calls.map(([t]) => t).filter((t) => t.phase === "write").map((t) => JSON.parse(String(t.files["concepts.json"]))[0]);
    expect(rows.map((r) => r.sources.length)).toEqual([10, 7, 8]);
    expect(rows[0]).not.toHaveProperty("before");
    expect(rows[1].before).toEqual(["2.1 Linear Systems", "Two Unknowns", "Three Unknowns", "Number of Solutions", "Augmented Matrix", "Elementary Row Operations", "Example 6", "Discussion"]);
    expect(rows[1].after).toEqual(["Two Facts", "Example 5", "Back Substitution", "Example 6"]);
    // 2.2 has an Example 6 of its own: the last part isn't told that it was done before.
    expect(rows[2].before).toContain("Elementary Row Operations");
    expect(rows[2].before).not.toContain("Example 6");
    expect(slideTitle("  \n2.1  Linear Systems\nWe define")).toBe("2.1 Linear Systems");
    expect(slideTitle("x1 + 3x2 = 0\nand")).toBeUndefined();
    // A line on every slide is the deck's own header.
    expect(headings(["LinAlg", "LinAlg", "Lines", "LinAlg", "LinAlg"])).toEqual(["Lines"]);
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
    expect(c.recall).toHaveLength(12);
    expect(c.recall[0].q).toBe("1.1");
    expect(c.recall.some((r) => r.q.startsWith("6."))).toBe(true);
    expect([c.prequestion, ...c.guesses!]).toHaveLength(3);
  });
});

describe("the writing's Markdown", () => {
  it("renders headings, lists and code instead of their marks", () => {
    const units = [slide(13)];
    // The slide itself comes first, so each claim after it names it.
    const { html } = referencePage(context(written([
      { t: "show", id: "u13" },
      { t: "say", ...said("### Linear combinations\nHow can you build a new vector?", "u13") },
      { t: "say", origin: "derived", ...said("### Pythagoras\n\nExpand the square.", "u13") },
      { t: "say", ...said("From highest to lowest\n\n1. Parentheses `()`\n2. Exponentiation `^`", "u13") },
      { t: "say", origin: "generated", ...said("Split it.\n\n```matlab\ntotal = 10 + ...\n        40 <= 50\n```", "u13") },
    ]), units));
    expect(html).toContain("<h4>Linear combinations</h4><p>How can you build a new vector? <span class=\"refs\">");
    expect(html).toContain('<p class="label by">AI derivation</p><h4>Pythagoras</h4><p>Expand the square.');
    expect(html).toContain("<ol><li>Parentheses <code>()</code></li><li>Exponentiation <code>^</code></li></ol><p><span class=\"refs\">Chapter 1.pdf, p. 13</span></p>");
    expect(html).toContain("<pre><code>total = 10 + ...\n        40 &lt;= 50</code></pre>");
    expect(html.slice(html.indexOf("<body>"))).not.toMatch(/###|```/);
  });

  it("keeps programs literal in practice, hints, answers, recall and pre-lecture questions", () => {
    const code = "a = 2;\nsave run1 a\nclear\nload run1 a";
    const q = "What is `a` now?\n\n```matlab\n" + code + "\n```";
    const first = "~~~python\nif x < 2:\n\tprint('**x**')\n~~~\nWhat prints?";
    const ctx = context(written([{
      t: "say", origin: "derived", question: q, hint: "```\nwhos\n```",
      ...said("~~~\na = 2\n~~~", "u1"),
    }], {
      recall: [{ q: first, ...said("x", "u1") }],
      prequestion: { q: first, ...said("Only when x is small.", "u1") },
    }), [slide(1)]);
    const { html } = referencePage(ctx);
    expect(html).toContain('<div class="q"><span class="tag">Practice from sources</span> <p>What is <code>a</code> now?</p><pre><code>' + code + "</code></pre></div>");
    expect(html).toMatch(/<summary>Hint<\/summary>[\s\S]*?<pre><code>whos<\/code><\/pre>[\s\S]*?<summary>Answer<\/summary>[\s\S]*?<pre><code>a = 2<\/code><\/pre>/);
    for (const page of [html, overviewPage(ctx).html]) {
      expect(page).toContain("<pre><code>if x &lt; 2:\n\tprint('**x**')</code></pre><p>What prints?</p>");
      expect(page).not.toMatch(/~~~|```/);
    }
  });

  it("accepts mixed languages, longer fences, CRLF and a final open fence without interpreting code", () => {
    const literal = "```html\n<script>**literal**</script>\n```\n\n\\(x\\)";
    const input = "````markdown\n" + literal + "\n`````\nNext\n~~~c++\n  a && b";
    const expected = "<pre><code>```html\n&lt;script&gt;**literal**&lt;/script&gt;\n```\n\n\\(x\\)</code></pre><p>Next</p><pre><code>  a &amp;&amp; b</code></pre>";
    expect(markdown(input.replaceAll("\n", "\r\n"))).toBe(expected);
    expect(paragraphs(input)).toBe(expected);
  });

  it("gives the writer a whole program, whatever its indents add to its length", () => {
    const quote = Array.from({ length: 80 }, (_, i) => " ".repeat(12) + `call${i}(x);`).join("\n");
    const source = (over: Partial<PageUnit>) => (evidenceFor(topic, [slide(1, { kind: "passage", visual: undefined, quote, ...over })], tree).json as { sources: { text: string }[] }).sources[0].text;
    expect(quote.length).toBeGreaterThan(1600);
    expect(source({ layout: "```\n" + quote + "\n```" })).toBe(quote);
    // Text without code is cut where it always was, so a saved lesson isn't written again.
    expect(source({})).toBe(quote.slice(0, 1600) + " …(cut)");
  });

  it("leaves a slide to the sentence under a heading that stands by itself", () => {
    const { html } = referencePage(context(written([{ t: "say", ...said("### Negatives", "u8") }, { t: "say", ...said("Turn the arrow round.", "u8") }]), [slide(8)]));
    expect(html).toMatch(/<h4>Negatives<\/h4><\/div><\/div>\s*<div class="said">[\s\S]*Turn the arrow round\.<\/p>[\s\S]*<details class="src"/);
    expect(html.match(/<details class="src"/g)).toHaveLength(1);
  });

  it("lets bold run across a formula and keeps a formula set over several lines whole", () => {
    expect(inline("**Extending to \\(\\mathbb R^n\\).** Then *so* `a*b*c`")).toBe("<strong>Extending to \\(\\mathbb R^n\\).</strong> Then <em>so</em> <code>a*b*c</code>");
    expect(inline("\\(a*b\\) and \\(c*d\\)")).toBe("\\(a*b\\) and \\(c*d\\)");
    expect(markdown("So\n\\[\\begin{aligned}x\n- y\n&=1\\end{aligned}\\]\nholds.")).toBe("<p>So \\[\\begin{aligned}x - y &amp;=1\\end{aligned}\\] holds.</p>");
  });

  it("keeps a table's cells whole when a formula or code in one has a bar", () => {
    const table = (...body: string[]) => markdown(["| Case | Result |", "|---|---|", ...body].join("\n"));
    const rows = (...body: string[]) => [...table(...body).matchAll(/<tr>(.*?)<\/tr>/g)].slice(1).map((m) => [...m[1].matchAll(/<td>(.*?)<\/td>/g)].map((c) => c[1]));
    expect(rows(
      String.raw`| \(k < 0\) | Length \(|k|\,\|v\|\), turned round |`,
      String.raw`| \(P(A|B)\) and \(\{x | x > 0\}\) | a \| b |`,
      "| `a || b` | `x \\| y` |",
      "| plain | **bold** |",
    )).toEqual([
      [String.raw`\(k &lt; 0\)`, String.raw`Length \(|k|\,\|v\|\), turned round`],
      [String.raw`\(P(A|B)\) and \(\{x | x &gt; 0\}\)`, "a | b"],
      ["<code>a || b</code>", "<code>x | y</code>"],
      ["plain", "<strong>bold</strong>"],
    ]);
    // Two prices side by side aren't a formula around the edge between them.
    expect(rows("| Cost ($) | Price ($) |")).toEqual([["Cost ($)", "Price ($)"]]);
  });

  it("names every page a claim rests on, also when only some of them are on the page already", () => {
    const { html } = referencePage(context(written([{ t: "say", ...said("Start here.", "u3") }, { t: "say", ...said("Then join both.", "u3", "u4") }]), [slide(3), slide(4)]));
    expect(html).toContain('<p>Then join both. <span class="refs">Chapter 1.pdf, p. 3, 4</span></p>');
    // The new one still opens right there.
    expect(html.slice(html.indexOf("Then join both."))).toMatch(/<summary>Slide · Chapter 1\.pdf, p\. 4<\/summary>/);
  });

  it("opens a file once with all the pages a claim cites, and names them once they are on the page", () => {
    const units = [slide(20), slide(17), slide(18), slide(3, { id: "other", sourceName: "Notes.pdf", sourcePath: "Notes.pdf", sourceId: "notes" })];
    const claim = { t: "say" as const, ...said("Neither needs orthogonality.", "u20", "u17", "other", "u18") };
    const { html, sections } = referencePage(context(written([claim, { ...claim, text: "Nor do these." }]), units));
    const folds = [...html.matchAll(/<details class="src"[^>]*><summary>([^<]+)<\/summary>([\s\S]*?)<\/details>/g)];
    expect(folds.map((m) => m[1])).toEqual(["Slides · Chapter 1.pdf, p. 17, 18, 20", "Slide · Notes.pdf, p. 3"]);
    expect(folds.map((m) => [...m[2].matchAll(/data-source-page="(\d+)"/g)].map((p) => p[1]))).toEqual([["17", "18", "20"], ["3"]]);
    expect(html).toContain('<p>Nor do these. <span class="refs">Chapter 1.pdf, p. 17, 18, 20; Notes.pdf, p. 3</span></p>');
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
    expect(wholeText("Run\n\n~~~\na. b\nc. d and more\n~~~", 20)).toBe("Run");
    expect(text("~~~\nlong line of code\n~~~", 14)).toBeUndefined();
    const q = "What does this return?\n```matlab\n" + "  a = a + 1;\n".repeat(60) + "```";
    expect(checkComposed({ recall: [{ q, a: "60", cite: ["s1"] }] }, "C1", ev, [], "balanced").recall[0].q).toBe(q);
    expect(wholeText("x".repeat(50), 20)).toBeUndefined();
  });
});

it("ends a long line to watch for at a sentence, not mid-word", () => {
  const ev = evidenceFor(topic, [slide(19)], tree);
  const c = checkComposed({ body: [], watch: { text: `Orthogonality needs no angle. ${"It includes zero vectors ".repeat(30)}`, cite: ["s1"] } }, "C1", ev, [], "learning");
  expect(c.watch?.text).toBe("Orthogonality needs no angle.");
});

describe("drawings from whole pages", () => {
  it("recovers printed numbers from cited slides when the cached writer used a descriptive heading", () => {
    const results = slideResults("Inverse\nTheorem 3.2.7 (Inverse formula)\nUse Theorem 3.2.8.\nDefinition 3.2.9\nTheorem 3.2.7\nProof) Omitted.");
    expect(results).toEqual({"Theorem 3.2.7":"(Inverse formula) Use Theorem 3.2.8.","Definition 3.2.9":""});
    const resultLabels = Object.keys(results);
    const c = written([{t:"say",...said("### The formula\n\nThe determinant must be nonzero.","u23")}]);
    const ctx = context(c,[slide(23,{resultLabels})]);
    const lesson = referencePage(ctx);
    expect(lesson.html).toContain("Theorem 3.2.7, Definition 3.2.9 · p. 23");
    expect(lesson.sections[0].semantic.text).toContain("Theorem 3.2.7");
    expect(lesson.html).not.toContain("3.2.8");
    expect(referencePage({...ctx,pictures:false}).html).toContain("Theorem 3.2.7");
  });

  it("puts a printed number on the block that states the result, never on another that cites the slide", () => {
    const printed = (page: number, text: string) => { const resultText = slideResults(text); return slide(page, { resultText, resultLabels: Object.keys(resultText) }); };
    const units = [
      printed(4, "Walks\nDefinition 5.1.1\nA walk is a sequence of adjacent vertices.\nTheorem 5.1.2 (Parity)\nThe number of vertices with odd degree is even."),
      printed(6, "Bridges\nA bridge is an edge that lies on no cycle.\nTheorem 5.1.3\nDeleting a bridge splits a connected graph into two components.\nProof) Exercise."),
      printed(8, "Trees\nTheorem 5.1.4\nEvery finite tree with several vertices has at least two leaves."),
      printed(9, "Trees\nTheorem 5.1.5\nTrees are acyclic."),
    ];
    const other = { id: "C2", label: "Trees", week: 1 };
    const say = (text: string, ...cite: string[]) => ({ t: "say" as const, ...said(text, ...cite) });
    const deletion = say("### Deletion\n\nDeleting a bridge splits a connected graph into two components.", "u6");
    const first = written([
      say("### Walks\n\n**Definition 5.1.1.** A walk is a sequence of adjacent vertices.", "u4"),
      say("**Theorem 5.1.2 (Parity).** The number of vertices with odd degree is even.", "u4"),
      say("### Bridges\n\nA bridge lies on no cycle.", "u6"),
      deletion,
    ]);
    const second = { ...written([say("Two components stay connected inside.", "u6"), say("A drawing helps.", "u8"),
      say("Count the edges.", "u9"), say("Mark the vertices.", "u9")]), concept: "C2" };
    const ctx = context(first, units, { concepts: [topic, other], tree: new Map([["C1", topic], ["C2", other]]) });
    ctx.writing!.composed.set("C2", second);
    const lines = (html: string) => [...html.matchAll(/<div class="ai"><p class="cite">([^<]*)<\/p>([\s\S]*?)<\/div>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, " ").trim().split(/\s+/)[0]]);
    // 5.1.1 and 5.1.2 already have their numbers. Nothing states 5.1.4 or 5.1.5,
    // even though two blocks cite the slide with the short theorem.
    expect(lines(referencePage(ctx).html)).toEqual([["Theorem 5.1.3 · p. 6", "Deletion"]]);
    // An excerpt of the block on another topic's pad carries the number too.
    ctx.writing!.composed.set("C2", { ...second, body: [], sharedExcerpt: deletion });
    expect(lines(referencePage(ctx).html)).toHaveLength(2);
  });

  it("keeps an explanatory slide out of sight before a guess and avoids ungrounded urgency", () => {
    const c = written([{t:"show",id:"u3"}],{preview:said("The diagram compares lines.","u3"),
      prequestion:{q:"How many intersections can two lines have?",...said("None, one or infinitely many.","u3")}});
    const ctx = context(c,[slide(3)],{priority:new Map([["C1",{rank:1,level:"high"}]])});
    const overview = overviewPage(ctx);
    expect(overview.html).toContain("High priority");
    expect(overview.html).not.toMatch(/examined soon|not yet known well/);
    expect(overview.html.replace(/<details\b[\s\S]*?<\/details>/g,"")).not.toMatch(/<img|infinitely many/);
    expect(referencePage(ctx).html).toContain("<img");
  });

  const ev = evidenceFor(topic, [slide(7), slide(8), slide(9, { visual: "answer" })], tree);
  const idOf = (page: number) => [...ev.ids].find(([, u]) => u.page === page)![0];
  const check = (body: unknown[], teaching: "learning" | undefined = "learning") => checkComposed({ body }, "C1", ev, [], teaching).body;

  it("takes a crop with a little air, falls back to the page, and never shows an answer sheet", () => {
    expect(check([{ t: "show", id: idOf(7), crop: [0.3, 0.7, 0.7, 0.9] }])).toEqual([{ t: "show", id: "u7", crop: [0.275, 0.675, 0.725, 0.925] }]);
    for (const crop of [undefined, "all", [0.5, 0.5, 0.4, 0.6], [0, 0, 1, 40], [0.1, 0.1, 0.12, 0.9]]) expect(check([{ t: "show", id: idOf(7), crop }])).toEqual([{ t: "show", id: "u7" }]);
    expect(check([{ t: "show", id: idOf(7), crop: [0.1, 0.1, 0.4, 0.4] }, { t: "show", id: idOf(7), crop: [0.6, 0.6, 0.9, 0.9] }])).toHaveLength(2);
    expect(check([{ t: "show", id: idOf(9) }])).toEqual([]);
    expect(check([{ t: "show", id: idOf(7) }, { t: "show", id: idOf(7) }])).toHaveLength(1);
    expect(checkComposed({ body: [{ t: "show", id: idOf(7) }] }, "C1", ev, []).body).toEqual([]);
  });

  it("sits beside the explanation on the Lesson and opens the topic on the Overview", () => {
    const crop = [0.28, 0.68, 0.72, 0.92];
    const c = written([{ t: "say", ...said("Follow v, then w.", "u7") }, { t: "show", id: "u7", crop }], { preview: said("Arrows add.", "u7") });
    const ctx = context(c, [slide(7)], { cutouts: new Map([[cutKey("u7", crop), "data:image/jpeg;base64,CUTS"]]) });
    for (const { html } of [referencePage(ctx), overviewPage(ctx)]) {
      expect(html).toContain('src="data:image/jpeg;base64,CUTS"');
      // The rest of the page is one tap away, under the sentence that cites it.
      expect(html.match(/<img/g)).toHaveLength(2);
      expect(html).toMatch(/<details class="src"[^>]*><summary>Slide · Chapter 1\.pdf, p\. 7<\/summary>\s*<figure[^>]*>\s*<img src="data:image\/jpeg;base64,AAAA"/);
    }
  });

  it("shows a drawing its words are about once, not the whole page above it as well", () => {
    const crop = [0.28, 0.68, 0.72, 0.92];
    const c = written([{ t: "say", ...said("In the diagram, w starts where v ends.", "u7") }, { t: "show", id: "u7", crop }]);
    const cutouts = new Map([[cutKey("u7", crop), "data:image/jpeg;base64,CUTS"]]);
    const { html } = referencePage(context(c, [slide(7)], { cutouts }));
    expect(html.indexOf("In the diagram")).toBeLessThan(html.indexOf("<img"));
    expect(html.match(/<img[^>]*data-folded/g)).toHaveLength(1);
    // Without the cut, the page itself is what's in sight.
    const whole = referencePage(context(c, [slide(7)])).html;
    expect(whole.match(/<img/g)).toHaveLength(1);
    expect(whole).not.toContain("data-folded");
  });

  it("opens the page a sentence points at, not every page of a summary", () => {
    const units = [1, 2, 3, 4].map((n) => slide(n));
    const open = (...cite: string[]) => overviewPage(context(written([], { preview: said("The arrow picture of a vector.", ...cite) }), units)).html.match(/<img(?![^>]*data-folded)/g)?.length ?? 0;
    expect(open("u1")).toBe(1);
    expect(open("u1", "u2", "u3", "u4")).toBe(0);
  });

  it("puts every page on the page, and in an older padSync names what it has no room for", () => {
    const units = [slide(1), slide(7), slide(8)];
    const c = written([{ t: "say", ...said("Follow v, then w.", "u7", "u8") }, { t: "show", id: "u7" }, { t: "show", id: "u8" }]);
    const all = referencePage(context(c, units)).html;
    expect(all.match(/<img/g)).toHaveLength(3);
    expect(all).not.toContain("See the original");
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

it("gives the writer the student's preferences and the app contract without a teaching recipe", () => {
  const prompts = (["learning", "balanced", "faithful"] as const).map(mode =>
    composePrompt("concepts.json", mode, false, false, true, undefined, true));
  for (const prompt of prompts) {
    expect(prompt).toContain("reader_feedback");
    expect(prompt).toContain("assessment field");
    expect(prompt).toContain("opening fence");
    expect(prompt).toContain(WORK_EXAMPLES);
    expect(prompt).toContain("recall never asks prequestion's question again");
  }
  // A drawing can only be cut out of a page the writer sees.
  const drawings = "When a page teaches with a drawing, show it beside the explanation";
  expect(prompts.map((prompt) => prompt.includes(drawings))).toEqual([true, true, false]);
  expect(composePrompt("concepts.json", "balanced")).not.toContain(drawings);
  for (const prompt of [...prompts, forYouPrompt("for-you.json")]) {
    expect(prompt).not.toMatch(/intuition|with numbers|1,000 words|easiest first|by hand first|first-year prose|ask[s]? why|one or two questions|easy to think/i);
  }
  expect(prompts[0]).toContain("more original examples");
  expect(prompts[1]).not.toContain("more original examples");
  expect(prompts[1]).toContain('every distinct exercise on a page whose material is "question"');
  expect(prompts[2]).toContain("direct support");
});

it("tells the writer and its checker what a figure without a caption shows, and that an AI read it", () => {
  const figure = (over: Partial<PageUnit> = {}) => slide(2, { visual: undefined, title: "Slope", ...over });
  const given = (u: PageUnit) => ({
    writer: (evidenceFor(topic, [u], tree).json as { sources: { text: string }[] }).sources[0].text,
    checker: claimsOf([written([{ t: "say", ...said("The line touches the curve.", u.id) }])], {}, new Map([[u.id, u]]), new Map())[0].cites[0].text,
  });
  const shows = "a line that touches a curve at P";
  expect(given(figure({ shows }))).toEqual({
    writer: `[a figure. An AI reading of the page says it shows: ${shows}]`, checker: `[figure, Slope. An AI reading of the page says it shows: ${shows}]`,
  });
  // Its own caption is the source's words. Without either, the text is as it was, so nothing is written again.
  expect(given(figure({ shows, quote: "Figure 1: a tangent" }))).toEqual({ writer: "[a figure, captioned: Figure 1: a tangent]", checker: "[figure: Figure 1: a tangent, Slope]" });
  expect(given(figure())).toEqual({ writer: "[a figure]", checker: "[figure, Slope]" });
  // The student sees the figure, never those words as if the slide said them.
  const u = figure({ shows });
  expect(referencePage(context(written([{ t: "show", id: u.id }]), [u])).html).not.toContain(shows);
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

  it("prefers the central idea and a different lecture, and lists full topic names without a graph", () => {
    const long = "Characterizations of invertibility and row equivalence";
    const rows = [{...topic,id:"C1.1",parent:"C1"},{...topic,id:"C1.2",parent:"C1",label:long},
      {...topic,id:"C1.3",parent:"C1"},{id:"C2.1",parent:"C2",label:"Indexing"}];
    const ctx = context(written([]),[slide(1)],{concepts:rows});
    ctx.writing!.week = {oneIdea:said("Invertibility","C1.2"),why:said("Solve systems","C1.3")};
    ctx.writing!.composed = new Map(rows.map(c=>[c.id,written([],{prequestion:guess("Guess "+c.id)})]));
    const {html} = overviewPage(ctx);
    const quick = html.slice(html.indexOf("Short on time?"),html.indexOf('<figure class="map"'));
    expect(quick).toMatch(/Guess C1\.2[\s\S]*Guess C2\.1[\s\S]*Guess C1\.3/);
    expect(quick).not.toContain("Guess C1.1");
    const mapStart = html.indexOf('<figure class="map"');
    expect(html.slice(mapStart,html.indexOf("</figure>",mapStart))).toContain(long);
    expect(html).not.toContain("Right: this week's concepts");
  });
});

it("describes how drawings, split sections and hidden answers appear in the app", () => {
  const prompt = composePrompt("concepts.json", "learning", false, false, true);
  for (const words of ['"crop":[left,top,right,bottom]', '"part":"2 of 3"', "Keep the hidden answer out"]) expect(prompt).toContain(words);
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
      const pages = JSON.parse(String(task.files["pages.json"]));
      expect(task.images).toHaveLength(25);
      return Object.fromEntries([2, 10, 19].map((page,i)=>{
        const id = pages[page-1].id;
        return ["R"+(i+1), { title: "Drawing "+page, concepts:["C1"],
          body: [{ t: "say", text: "Follow v, then w.", cite: [id] }, { t: "show", id, crop: [0.3, 0.7, 0.7, 0.9] }],
          preview: { text: "Vectors on slide "+page+".", cite: [id] } }];
      }));
    }) as AgentTask;
    const pdfPages = vi.fn(async (_file: string, pages: number[]) => Object.fromEntries(pages.map((n) => [`page-${n}.jpg`, Buffer.from(`sharp ${n}`)])));
    const ink = vi.fn(async (data: object) => (data as { crops: { image: string; rect: number[] }[] }).crops.map((c) => {
      expect(c.rect).toEqual([0.275, 0.675, 0.725, 0.925]);
      return Buffer.from(`cut from ${Buffer.from(c.image, "base64")}`).toString("base64");
    }));
    const request = { version: 3, course: "LinAlg", step: "pages", teaching: "learning", pictures: true, commentary: true, weeksToRender: [1], sources: [source], weeks: [{ n: 1 }], concepts: [topic] };
    const pictures = new Map<string, string>();
    const send = async (list: { id: string; data: string }[]) => { for (const p of list) pictures.set(p.id, Buffer.from(p.data, "base64").toString()); };
    const deps = { root, progress: () => {}, agent, pdfPages, ink: ink as never, pictures: { send }, extract: async () => { throw new Error("already read"); } };
    const cuts = [2, 10, 19].map((n) => `cut from sharp ${n}`);
    const shown = (html: string) => [...html.matchAll(/src="#picture-([0-9a-f]{32})"/g)].map((m) => pictures.get(m[1])!);
    for (let run = 0; run < 2; run++) {
      const r = await runPipeline(request, deps);
      expect(r.warnings).toEqual([]);
      const [reference, overview] = r.pages;
      // The three drawings, then every slide whole: under the sentence that cites it, or in "More".
      expect(shown(reference.html).filter((p) => p.startsWith("cut"))).toEqual(cuts);
      expect(new Set(shown(reference.html)).size).toBe(28);
      expect(shown(overview.html)[0]).toBe("\u0002".repeat(100_000));
      expect(shown(overview.html)).toContain(cuts[0]);
      for (const page of [2,10,19]) expect(overview.html).toContain("Vectors on slide "+page+".");
    }
    // An app that needs the pictures in the page keeps the drawings, and says what it left out.
    const older = await runPipeline({ ...request, pictures: undefined }, deps);
    for (const cut of cuts) expect(older.pages[0].html).toContain(Buffer.from(cut).toString("base64"));
    expect(older.pages[0].html.match(/<img/g)).toHaveLength(3);
    expect(older.warnings.join(" ")).toContain("left out some of the Lesson's drawings");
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

  it("is optional, and how the student is assessed goes with every topic", () => {
    expect(composePrompt("concepts.json", "learning", false, false, true)).toContain("Optional hints");
    expect(JSON.stringify(evidenceFor(topic, [slide(2)], tree, undefined, undefined, "Finals on paper").json)).toContain("Finals on paper");
  });
});

describe("partial rejection of unsupported prose", () => {
  it("keeps a checked program while removing only a complete, independent sentence", async () => {
    const { withoutSentence } = await import("../bridge/code-fences");
    const code = "\x60\x60\x60java\nboolean contains(Point[] arr, Point pt) {\n  return true;\n}\n\x60\x60\x60";
    const valid = "Search accepts a point as input.";
    const bad = "The loop visits every element.";
    expect(withoutSentence([valid,bad,code].join("\n\n"),bad)).toBe([valid,code].join("\n\n"));
    // As it was lost on a real night: after the program, with another sentence behind it.
    const next = "The parameter is declared as `Object`.";
    expect(withoutSentence(["## Search any array", code, bad + " " + next].join("\n\n"), bad)).toBe(["## Search any array", code, next].join("\n\n"));
    for (const value of [bad+" This is always fast.",bad+" "+bad,"1. "+bad,"## "+bad,"> "+bad,"| "+bad+" |","Maybe "+bad,"\x60\x60\x60\n"+bad+"\n\x60\x60\x60"]) {
      expect(withoutSentence(value+"\n\n"+valid,bad)).toBeUndefined();
    }
  });

  it("checks a summary against just its cited passages, and records the rejected sentence", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(),"week-evidence-"));
    try {
      const quote = "A vector has magnitude and direction. Its magnitude is a nonnegative number.";
      const passage = slide(1, {kind:"passage", quote, visual:undefined, image:undefined});
      const good = "A vector has a direction.";
      const bad = "Its length must be negative.";
      let summary = "", reviewed = "";
      const agent: AgentTask = async ({phase,files}) => {
        if(phase==="write") return { C1:{body:[{ t:"say",...said(good+" "+bad,"s1") },{t:"show",id:"s1"}],preview:said("Learn about vectors.","s1"),recall:[]} };
        if(phase==="summary") {
          summary=String(files["week.json"]);
          return {summary:said("A vector has magnitude.","C1")};
        }
        const input=JSON.parse(String(files["claims.json"]));
        const claim=input.claims.find((c:{key:string})=>c.key==="week/summary");
        if(claim) reviewed=claim.cites.map((id:string)=>input.sources[id].text).join(" ");
        return { reject: [{key:"C1/body/0",why:"Negative is incorrect.",sentence:bad}] };
      };
      const result=await writeWeek({ agent,cacheDir,tree,concepts:[topic],units:()=>[passage],label:"Week 1",warnings:[],progress:()=>{} });
      expect(summary).toContain(quote);
      expect(reviewed).toContain(quote);
      expect(result.week.summary?.text).toBe("A vector has magnitude.");
      expect(result.composed.get("C1")?.body).toMatchObject([{text:good},{t:"show"}]);
      expect(result.composed.get("C1")?.report?.rejected[0].text).toBe(bad);
    } finally { await rm(cacheDir,{recursive:true,force:true}); }
  });
});

it("retains a prediction, removes a paraphrase and hides a new application answer until review", () => {
  const question = "Predict the counts from \\((12,4,32,10)\\).";
  const w = written([{t:"say", ...said("Group the observations.","u1")}],{
    prequestion:{q:question,...said("Yes. The counts are \\(3,2,1\\).","u1")},
    recall:[{q:"What counts result from \\((12,4,32,10)\\)?",...said("\\(3,2,1\\), respectively.","u1")},
      {q:"How about \\((12,4,32,11)\\)?",...said("\\(3,2,1\\), respectively.","u1")}],
  });
  const ctx = context(w,[slide(1)]);
  ctx.writing!.week = {title:said("Comparing samples","C1"),application:{question:"Predict the effect of one more observation.",...said("Add one to its group.","C1")}};
  const page = referencePage(ctx).html;
  expect(page).toContain("Predict the counts");
  expect(page).not.toContain("What counts result");
  expect(page).toContain("How about");
  expect(page).toMatch(/Try a new case[\s\S]*Predict the effect[\s\S]*<summary>Answer<\/summary>[\s\S]*Add one to its group/);
  expect(overviewPage(ctx).html).not.toContain("Add one to its group");
  expect(page).toContain("Comparing samples");
});
