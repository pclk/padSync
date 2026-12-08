// A week that reaches every branch of the pages (bridge/pages.ts): written and plain concepts, every
// block kind, clips (tidied, with key frames and Lectern links), figures, pictures of pages that
// couldn't be read, problems with solutions from their own or a paired file, practice, the review,
// the concept map, For you, and what the run made and took out.
import type { PageContext, PageUnit } from "../../bridge/pages";
import type { Composed } from "../../bridge/compose";
import type { ConceptReport } from "../../bridge/report";

const IMG = "data:image/jpeg;base64,AAAA";
const unit = (id: string, over: Partial<PageUnit>): PageUnit => ({
  id, kind: "passage", concepts: ["C1"], quote: `Quote ${id}.`, sourceId: `src-${id}`, sourceName: "notes.pdf", sourcePath: "notes.pdf", sourceClass: "notes", page: 3, ...over,
} as PageUnit);

const units: PageUnit[] = [
  unit("p1", { role: "definition", title: "Definition", alsoIn: [{ id: "x", sourceId: "s2", sourceName: "slides.pptx", page: 4 }] }),
  unit("p2", { md: true, quote: "# Heading\n\n- one\n- two\n\n1. first\n2) second\n\n| a | b |\n|---|---|\n| $x$ | `y` |\n\nSo **bold** and *it*, $$e^x$$ and \\(a\\)." }),
  unit("clip", { t: 754, tEnd: 790, quote: "So um the the series, uh, converges.", sourceName: "L09.mp4", sourcePath: "lectures/L09.mp4", image: IMG, watch: "/watch/m/clip?t=754", title: "Convergence" }),
  unit("clip2", { t: 30, quote: "Plain words.", sourceName: "L09.mp4", sourcePath: "lectures/L09.mp4" }),
  unit("fig", { kind: "figure", image: IMG, title: "Figure 1", quote: "A curve\nover two lines" }),
  unit("orig", { originalPage: true, image: IMG, page: 9 }),
  unit("orig2", { originalPage: true, page: 10 }),
  unit("book", { sourcePath: "textbooks/epp.pdf", sourceName: "epp.pdf", page: 513, quote: "A textbook passage long enough to be a gist of the concept." }),
  unit("q1", { kind: "problem", title: "Q1", marks: 4, pastYear: true, solution: "Use the ratio test.\n\nThen conclude.", solutionFrom: { sourceId: "ans", sourceName: "answers.pdf", page: 2 } }),
  unit("q2", { kind: "problem", marks: 1, solution: "$x = 1$", md: true }),
  unit("q3", { kind: "problem", title: "Q3" }),
  unit("ex1", { kind: "exercise", title: "Exercise 1" }),
  unit("c2p", { concepts: ["C2", "C1"], quote: "Concept two's passage, written plainly and long enough." }),
  unit("c2q", { kind: "problem", concepts: ["C2"], title: "C2 problem", solution: "Done." }),
  unit("early", { kind: "problem", concepts: ["C0"], title: "Earlier", solution: "Before." }),
];
const byId = new Map(units.map((u) => [u.id, u]));
const tree = new Map([
  ["C0", { id: "C0", label: "Sequences" }],
  ["C", { id: "C", label: "Series" }],
  ["C1", { id: "C1", label: "Convergence", parent: "C", related: ["C0"] }],
  ["C2", { id: "C2", label: "Ratio test", parent: "C1" }],
]);
const said = (text: string, cite: string[] = ["p1"]) => ({ text, cite });
const composed: Composed = {
  concept: "C1",
  body: [
    { t: "say", ...said("A series **converges** when $S_n$ settles.", ["p1", "book"]) },
    { t: "show", id: "p2", why: "The notes *define* it." },
    { t: "show", id: "fig" },
    { t: "show", id: "q3" },
    { t: "pitfall", ...said("Don't confuse terms and sums.") },
    { t: "example", id: "q2" },
    { t: "compare", ids: ["clip", "book"], ...said("The lecture and the book agree.", ["clip", "book"]) },
    { t: "show", id: "missing" },
  ],
  recall: [{ q: "When does it converge?", ...said("When $|r|<1$.") }],
  problems: ["q1", "c2q"],
  preview: said("A preview."),
  prequestion: { q: "Guess: does 1/n converge?", ...said("No.") },
  watch: said("Watch the ratio test."),
};
const report = (concept: string, written: boolean): ConceptReport => ({
  concept, label: concept, written, reason: written ? undefined : "the check failed", sources: 1, rest: 2, problems: 1, folded: 1,
  blocks: {}, recall: 1, uncited: written ? ["u"] : [], rejected: written ? [{ text: "r", why: "w" }] : [], rewritten: written,
  coverage: { definition: true, intuition: false, example: false, practice: true },
  missing: ["intuition", "example"], leads: [{ role: "intuition", unit: { id: "book", sourceName: "epp.pdf", page: 513 } }, { role: "example", concept: { id: "C0", label: "Sequences" } }],
  readingMinutes: concept === "C1" ? 3.4 : 0.5,
} as unknown as ConceptReport);

export function pageFixture(): PageContext {
  return {
    course: "MA1 <Calculus>", week: 5, weekInfo: { n: 5, label: "Series & tests" },
    concepts: [tree.get("C1")!, tree.get("C2")!], tree,
    units: new Map([["C1", units.filter((u) => u.concepts.includes("C1"))], ["C2", units.filter((u) => u.concepts[0] === "C2")]]),
    doc: "ma1/w05", byId,
    writing: {
      composed: new Map([["C1", composed]]),
      week: { summary: said("This week: series."), why: said("Because sums."), oneIdea: said("Partial sums settle.") },
      rest: new Map([["C1", [byId.get("book")!]]]),
      alsoIn: new Map([["p1", [{ id: "x", sourceId: "s2", sourceName: "slides.pptx", page: 4 }]]]),
    },
    extras: {
      buildsOn: [{ id: "C0", week: 4, q: "What is a sequence?", a: "A list.", cite: ["early"] }, { id: "C", week: 3 }],
      heading: byId.get("q1"), interleave: [byId.get("early")!],
      pastPapers: [{ id: "C1", papers: ["2023", "2024"] }, { id: "C2", papers: [] }],
      practice: { C1: [{ unit: byId.get("early")!, via: "earlier", week: 4 }, { unit: byId.get("c2q")!, via: "related" }] },
    },
    priority: new Map([["C2", { rank: 0, level: "high" as const }], ["C1", { rank: 1, level: "low" as const }]]),
    report: { week: 5, concepts: [report("C1", true), report("C2", false)], rejected: [{ text: "x", why: "y" }] },
    forYou: new Map([["C1", { concept: "C1", basis: [{ kind: "gap", text: "Why *ratio*?", at: Date.UTC(2026, 10, 2) }, { kind: "question", text: "Q?", at: 0 }], body: [{ t: "say", ...said("For you.") }], recall: [{ q: "Again?", ...said("Yes.") }] }]]),
  };
}

