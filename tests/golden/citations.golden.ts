import { it } from "vitest";
import { clock, parseAnchor, resolveAnchor, splitCitations, citationsBlock, type CitationAnchor } from "@/lib/citations";
import { writeGolden } from "./write";

// Citations (src/lib/citations.ts), ported in ios/Packages/PadModel/Sources/PadModel/Citations.swift:
// anchors from untrusted JSON, a reply's citations block, how an anchor opens here, the clock.

it("writes citations goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const anchors: unknown[] = [
    { kind: "pdf", label: " Lecture 5 slides, p. 12 ", page: 12, documentId: "doc1", region: { x: 0.1, y: -0.2, w: 1.4, h: 0.3 }, quote: "  reflexive  " },
    { kind: "pdf", label: "p. 3", page: "3.7", course: "CS1231S", path: "lectures/l5.pdf", sourceId: "src1" },
    { kind: "pdf", label: "no page", page: 0 },
    { kind: "pdf", label: "bad region", page: 2, region: { x: 0.1, y: 0.1, w: 0, h: 0.2 } },
    { kind: "slide", label: "Slide 4", slide: 4.9, documentId: "deck" },
    { kind: "slide", label: "Slide 0", slide: 0 },
    { kind: "recording", label: "Lecture 5 at 14:05", t: 845, end: 900, module: "CS1231S", recordingId: "rec5", sourceId: "s9" },
    { kind: "recording", label: "end before", t: 845, end: 800, module: "m", recordingId: "r" },
    { kind: "recording", label: "no module", t: 1, recordingId: "r" },
    { kind: "section", label: "Week 3 · Substitution", notebookId: "nb", sectionId: "s", concept: "C3.1" },
    { kind: "section", label: "missing ids", notebookId: "nb" },
    { kind: "section", label: "lab.md", quote: "18 seeds germinated" },
    { kind: "excerpt", label: "notes.md", quote: "A forest has n-c edges." },
    { kind: "excerpt", label: "empty", quote: " " },
    { kind: "pdf", page: 1 },
    { kind: "video", label: "x" },
    "not an object",
    null,
    { kind: "pdf", label: "x".repeat(250), page: 1, quote: "q".repeat(1300), path: "p".repeat(600) },
  ];
  for (const [i, a] of anchors.entries()) cases.push({ name: `parse-${i}`, input: { op: "parse", anchor: a }, output: parseAnchor(a) });

  const replies = [
    `See [cite:c1] and [cite:c2].\n\n${citationsBlock({ c1: { kind: "slide", label: "Slide 4", slide: 4 } as CitationAnchor, c2: { kind: "section", label: "Page", notebookId: "n", sectionId: "s" } as CitationAnchor })}`,
    "Array form [cite:c1]\n```padsync-citations\n[{\"kind\":\"pdf\",\"label\":\"p1\",\"page\":1},{\"id\":\"x-2\",\"kind\":\"slide\",\"label\":\"s\",\"slide\":2},{\"id\":\"bad id!\",\"kind\":\"slide\",\"label\":\"s\",\"slide\":2}]\n```\n",
    "Broken\n```padsync-citations\n{not json\n```",
    "Unfinished\n```padsync-citations\n{\"c1\": {\"kind\"",
    "No block at all [cite:c1]   ",
  ];
  for (const [i, r] of replies.entries()) {
    const s = splitCitations(r);
    cases.push({ name: `split-${i}`, input: { op: "split", output: r }, output: { text: s.text, anchors: Object.fromEntries(s.anchors) } });
  }

  const envs: { sources: Record<string, "live" | "deleted">; cached: string[]; bridge: boolean; sections: string[] }[] = [
    { sources: { src1: "live", s9: "live" }, cached: ["doc1"], bridge: true, sections: ["nb/s"] },
    { sources: { src1: "deleted" }, cached: [], bridge: false, sections: [] },
    { sources: {}, cached: ["deck"], bridge: false, sections: ["nb/s"] },
    { sources: {}, cached: [], bridge: true, sections: [] },
  ];
  const parsed = anchors.map(parseAnchor).filter((a): a is CitationAnchor => !!a);
  for (const [e, env] of envs.entries())
    for (const [i, a] of parsed.entries())
      cases.push({ name: `resolve-${e}-${i}`, input: { op: "resolve", anchor: a, env }, output: resolveAnchor(a, {
        sourceState: (id) => env.sources[id],
        pdfCached: (id) => env.cached.includes(id),
        bridge: env.bridge,
        sectionExists: (n, s) => env.sections.includes(`${n}/${s}`),
      }) });
  for (const t of [0, 5.4, 59.6, 61, 3599, 3600, 7322, -3]) cases.push({ name: `clock-${t}`, input: { op: "clock", t }, output: clock(t) });
  writeGolden("citations", { source: "src/lib/citations.ts" }, cases);
});
