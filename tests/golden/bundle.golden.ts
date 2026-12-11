// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "vitest";
import { DEFAULT_CONTEXT, buildBundle, type BundleInput, type ContextOptions, type Raster } from "@/lib/context";
import { companionOf, readingContext } from "@/lib/reading";
import { hintBundle, hintContext } from "@/lib/hints";
import { readView } from "@/lib/section-span";
import { studyFile } from "@/lib/study-file";
import { htmlText } from "@/lib/html-page";
import type { ReadingData } from "@/lib/types";
import { writeGolden } from "./write";

// What a prompt sends (src/lib/context.ts and friends), ported in
// ios/Packages/PadModel/Sources/PadModel/AskBundle.swift. The wrapper below is ios/renderer/main.tsx's
// padsyncBundle, which the Swift port replaces. Long base64 strings are written as
// { "$repeat": char, "n": count } and outputs keep only their length, so the file stays small.

function padsyncBundle(input: BundleInput & { reading?: ReadingData }, scope: "section" | "selection" | "notebook", sectionId: string, span?: { sectionIds: string[]; view: unknown; hint?: boolean; focus?: Raster | null }) {
  const companion = companionOf(input);
  const o: ContextOptions = {
    ...(companion ? { reading: readingContext(input.title, companion, input.sections, input.sections.findIndex((s) => s.id === sectionId)) } : {}),
    ...DEFAULT_CONTEXT,
    scope: scope === "selection" ? "selection" : scope === "notebook" ? "all" : "sections",
    sectionIds: scope === "section" ? (span?.sectionIds.length ? span.sectionIds : [sectionId]) : [],
    view: scope === "section" ? readView(span?.view) : null,
  };
  if (span?.hint) {
    const b = buildBundle(input, hintContext(o, sectionId));
    return b.error ? b : hintBundle(b, span.focus);
  }
  return buildBundle(input, o);
}

const repeatOf = (r: { $repeat: string; n: number }) => r.$repeat.repeat(r.n);
const expand = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(expand)
  : v && typeof v === "object" ? ("$repeat" in v ? repeatOf(v as unknown as { $repeat: string; n: number }) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)])))
  : v;
const shrink = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(shrink)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "base64" && typeof x === "string" && x.length > 200 ? `$len:${x.length}` : shrink(x)]))
  : v;
const big = (n: number, c = "A") => ({ $repeat: c, n });

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
const corpus = (f: string) => readFileSync(path.resolve(__dirname, "../fixtures/corpus", f), "utf8");

const HTML = [
  corpus("lesson-clean.html"),
  corpus("lesson-degraded.html"),
  `<h2>Sets &amp; maps</h2><p>A map <span data-math>f: A \\to B</span>&nbsp;is total &#x2192; defined everywhere.<br>Line two<br/>three</p><ul><li>one</li><li>two <b>bold</b></li></ul><ol><li>first<li>second</ol>`,
  `<table><tr><th>x</th><th>y</th></tr><tr><td>1</td><td>2</td></tr></table><script>alert(1)</script><style>p{}</style><p>after</p><!-- note --><div data-math="display">\\int_0^1 x\\,dx</div>`,
  `<p>Unclosed para<p>second para<div>block</div><details><summary>Show</summary><p>hidden &lt;answer&gt;</p></details><figure><svg><text>label</text></svg><figcaption>Cap</figcaption></figure>`,
  `   plain   text \t with   spaces\n\n\n\nand gaps   `,
];

const blocks = [
  { type: "markdown", text: "Some *text* with $x^2$." },
  { type: "code", language: "python", code: "print(1)" },
  { type: "code", code: "no lang" },
  { type: "divider" },
  { type: "image", src: PNG, alt: "a dot", caption: "Figure 1" },
  { type: "image", src: PNG, alt: "same dot again" },
  { type: "image", src: JPG },
  { type: "image", src: "https://example.com/x.png", alt: "remote" },
  { type: "image", src: "data:image/svg+xml;utf8,<svg/>", alt: "svg" },
  { type: "callout", style: "key-idea", title: "Remember", text: "Line 1\nLine 2" },
  { type: "callout", style: "warning", text: "Careful" },
  { type: "steps", title: "Method", problem: "Solve x+1=2", steps: [{ text: "Subtract 1", why: "isolate x" }, { text: "Done" }], result: "x = 1", blankWhy: true },
  { type: "steps", steps: [{ text: "Only", why: "because" }] },
  { type: "glossary", title: "Terms", terms: [{ term: "Set", definition: "A collection", example: "{1,2}" }, { term: "Map", definition: "A rule" }], hideDefinitions: true },
  { type: "conceptMap", nodes: [{ id: "a", label: "Sets", note: "base" }, { id: "b", label: "Maps" }], links: [{ from: "a", to: "b", label: "between" }, { from: "b", to: "zz" }] },
  { type: "cloze", text: "A {{ bijection }} is {{one-to-one}} and onto.", hint: "think inverses" },
  { type: "recall", title: "Quiz", items: [{ q: "What is a set?", a: "A collection", space: 120 }, { q: "Empty?" }] },
  { type: "rewrite", text: "Line a\nLine b" },
  { type: "rewrite", prompt: "Say it simply", text: "x" },
  { type: "prompt", text: "Write it out" },
  { type: "checkpoint", items: ["I can define a set", "I can draw a map"] },
  { type: "space", height: 200 },
];

const section = (id: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, data: { order: 0, blocks: [], template: "plain", createdAt: 0, ...data }, notes: [], lastActivity: 0, ...extra });

it("writes bundle goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  for (const [i, h] of HTML.entries()) cases.push({ name: `html-${i}`, input: { op: "html", body: h }, output: htmlText(h) });

  const sections = [
    section("s1", { title: "Intro", blocks: blocks.slice(0, 9), tags: ["week 1", "sets"], marks: 5, timeLimitMinutes: 20, solution: "The answer is 42.", kind: "question", objectives: ["define"] }, { notes: ["first note", "  ", "second"], render: { base64: "iVBORrender1", width: 1376, height: 900 } }),
    section("s2", { title: "Study blocks", blocks: blocks.slice(9) }, { renderParts: [{ base64: "part1", width: 1376, height: 1800 }, { base64: "part2", width: 1376, height: 400 }] }),
    section("s3", { title: "Équations élégantes — ÜBER long title that goes on and on and on", pdf: { name: "lec.pdf", page: 3, text: "PDF page text" }, blocks: [] }, { renderNote: "could not render" }),
    section("s4", { html: { body: HTML[0], css: "", concept: "C5.1" }, title: "Relations" }, { render: { base64: "rel", width: 1376, height: 2000 } }),
    section("s5", { blocks: [{ type: "markdown", text: "untitled section" }], margin: { side: "left", width: 0.3 } }, { inked: false }),
    // A pipeline page with its semantic tree (plan 4.7): the AI reads the tree's text, not the HTML's.
    section("s6", { html: { body: HTML[0], css: "", concept: "C5.2", semantic: { version: 1, concept: "C5.2", title: "C5.2 Partitions", nodes: [], text: "## Partitions (C5.2)\n\n> A partition.\n> — notes.pdf, p. 2\n\n[Written by AI from notes.pdf, p. 2] Blocks are disjoint." } }, title: "Partitions" }),
  ];
  const nb = { title: "Discrete Maths", sections };
  const view = { slices: [{ sectionId: "s1", y0: 100, y1: 700, h: 900 }, { sectionId: "s2", y0: 0, y1: 300 }, { sectionId: "bad", y0: 5, y1: 5 }], x0: -10, x1: 900 };
  const runs: [string, unknown, string, string, unknown?][] = [
    ["notebook", nb, "notebook", "s1"],
    ["section", nb, "section", "s1"],
    ["section-span", nb, "section", "s1", { sectionIds: ["s1", "s2"], view }],
    ["section-viewport-full-width", nb, "section", "s2", { sectionIds: ["s2"], view: { slices: [{ sectionId: "s2", y0: 0, y1: 10 }], x0: 0, x1: 1376 } }],
    ["section-html", nb, "section", "s4"],
    ["section-semantic", nb, "section", "s6"],
    ["section-pdf", nb, "section", "s3"],
    ["selection-crop", { ...nb, selection: { sectionId: "s2", crop: { base64: "cropdata", width: 400, height: 300 } } }, "selection", "s2"],
    ["selection-text", { ...nb, selection: { sectionId: "s3", text: "  highlighted words  " } }, "selection", "s3"],
    ["selection-empty", { ...nb, selection: { sectionId: "s3", text: "   " } }, "selection", "s3"],
    ["hint", nb, "section", "s2", { sectionIds: ["s2"], view: null, hint: true, focus: { base64: "focus", width: 200, height: 100 } }],
    ["hint-no-focus", nb, "section", "s1", { sectionIds: ["s1"], view, hint: true, focus: null }],
    ["reading-whole-book", { ...nb, reading: { companion: true, reached: 2, author: "Rosen" } }, "notebook", "s2"],
    ["reading-ahead", { ...nb, reading: { companion: true, reached: 0 } }, "section", "s4"],
    ["reading-current-further", { ...nb, reading: { companion: true } }, "section", "s5"],
    ["nothing-chosen", nb, "section", "missing"],
    ["too-large-renders", { title: "Big", sections: [0, 1, 2].map((k) => section(`b${k}`, { title: `Big ${k}` }, { render: { base64: big(1_100_000), width: 2752, height: 4000 } })) }, "notebook", "b0"],
    ["too-large-text", { title: "Huge", sections: [section("h1", { blocks: [{ type: "markdown", text: big(3_300_000, "x") }] })] }, "notebook", "h1"],
    ["selection-too-large", { title: "Sel", sections: [section("q1", {})], selection: { sectionId: "q1", crop: { base64: big(3_300_000), width: 3000, height: 3000 } } }, "selection", "q1"],
    ["empty-title", { title: "  ", sections: [section("e1", { title: "  " })] }, "notebook", "e1"],
  ];
  for (const [name, input, scope, sectionId, span] of runs) {
    const out = padsyncBundle(expand(input) as never, scope as never, sectionId, expand(span) as never);
    cases.push({ name: `bundle-${name}`, input: { op: "bundle", input, scope, sectionId, span: span ?? null }, output: shrink(out) });
  }

  const nbOverview = { data: { title: "Overview", doc: "x/overview" } };
  const nbRef = { data: { title: "Reference", doc: "x/reference" } };
  const course = { data: { name: "CS1231S", course: { code: "CS1231S", concepts: [{ id: "C5.1", label: "Equivalence relations" }] } } };
  const record = { concept: "C5.1", summary: "Got reflexive", questions: [{ id: "q", text: "Why symmetric?", at: 1, phase: "survey" }, { id: "q2", text: "Closed", at: 1, phase: "survey", closedAt: 2 }], gaps: [{ id: "g", text: "transitivity", at: 1, misconception: true }, { id: "g2", text: "old", at: 1, misconception: true, closedAt: 3 }, { id: "g3", text: "plain gap", at: 1 }], conversations: [], recorded: [], updatedAt: 0, interpretation: "arrows", satisfied: { user: Date.UTC(2026, 11, 3, 18) }, reopened: { what: "new slides", at: 1 } };
  const studies: [string, unknown][] = [
    ["recite", { notebook: nbRef, section: { data: { title: "Eq", html: { body: "", css: "", concept: "C5.1" } } }, course, record }],
    ["survey-no-record", { notebook: nbOverview, section: { data: { title: "Eq", html: { body: "", css: "", concept: "C9.9" } } }, course, record: null }],
    ["review", { notebook: nbRef, section: { data: { html: { body: "", css: "", concept: "review-w5" } } }, course, record: { ...record, summary: undefined, interpretation: undefined, satisfied: undefined, reopened: undefined } }],
    ["no-concept", { notebook: nbRef, section: { data: { title: "x" } }, course, record: null }],
  ];
  // The Concept Context: prerequisites (parent, earlier-week related), mastery from cards and dialogues.
  const tree = { data: { name: "CS1231S", course: { code: "CS1231S", concepts: [
    { id: "C2", label: "Sets", week: 2 }, { id: "C3", label: "Functions", week: 3 }, { id: "C4", label: "Logic", week: 4 }, { id: "C5", label: "Relations", week: 5 },
    { id: "C5.1", label: "Equivalence relations", parent: "C5", related: ["C2", "C3", "C4", "C9", "C5.1", "missing"] }, { id: "C9", label: "Graphs", week: 9 },
  ] } } };
  const solid = { concept: "C3", questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 0, phases: { recite: 5, review: 6 }, satisfied: { user: 7, ai: true } };
  const shaky = { concept: "C2", questions: [], gaps: [{ id: "g1", text: "subset vs element", at: 1 }, { id: "g2", text: "closed", at: 1, closedAt: 2 }], conversations: [], recorded: [], updatedAt: 0, phases: { recite: 5 } };
  const own = { ...record, phases: { recite: 3 }, satisfied: { ai: true } };
  const refSec = { data: { title: "Eq", html: { body: "", css: "", concept: "C5.1" } } };
  studies.push(
    ["context-cold", { notebook: nbRef, section: refSec, course: tree, record: null }],
    ["context-studies-recall", { notebook: nbRef, section: refSec, course: tree, record: own, studies: [shaky, solid, { ...own, summary: "stale" }], recall: { "C5.1": 0.8125, C5: 0.8125, C4: 0.9, C2: 0.7 } }],
    ["context-solid", { notebook: nbRef, section: refSec, course: tree, record: { ...own, gaps: [], satisfied: { user: 9, ai: true }, phases: { recite: 1, review: 2 } }, studies: [solid], recall: { "C5.1": 0.95, C5: 0.95 } }],
    ["problem-transfer", { notebook: { data: { title: "Practice" } }, section: { data: { kind: "problem", title: "Q", transferMeta: { conceptId: "C5.1" }, tags: ["transfer", "C5.1"] } }, course: tree, record: null }],
    ["problem-tag", { notebook: { data: { title: "Diag" } }, section: { data: { kind: "problem", title: "Q", tags: ["diagnostic", "C3"] } }, course: tree, record: solid, studies: [shaky] }],
    ["problem-follow-up", { notebook: { data: { title: "Follow" } }, section: { data: { kind: "problem", title: "Q", followUp: { courseId: "x", concept: "C9", checkId: "k" } } }, course: tree, record: null }],
    ["problem-no-concept", { notebook: { data: { title: "P" } }, section: { data: { kind: "problem", title: "Q", tags: ["practice", "c5.1x"] } }, course: tree, record: null }],
    ["notes-with-tag", { notebook: { data: { title: "P" } }, section: { data: { title: "Q", tags: ["C3"] } }, course: tree, record: null }],
  );
  for (const [name, input] of studies) {
    const i = input as { notebook: never; section: never; course: never; record: never; studies?: never; recall?: never };
    cases.push({ name: `study-${name}`, input: { op: "study", input }, output: studyFile(i.notebook, i.section, i.course, i.record, { studies: i.studies, recall: i.recall }) });
  }
  writeGolden("bundle", { source: "src/lib/context.ts, blocks.ts, section-span.ts, reading.ts, hints.ts, study-file.ts, html-page.ts htmlText" }, cases);
});
