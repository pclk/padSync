import { describe, expect, it } from "vitest";
import { overviewPage, referencePage, renderOverview, renderReference } from "../bridge/pages";
import { semanticText, type PageNode, type SemNode } from "../bridge/page-tree";
import { pageFixture as context } from "./helpers/page-fixture";

const kinds = (n: PageNode, out = new Set<string>()) => {
  if (typeof n !== "string" && "tag" in n) {
    if (n.sem) out.add(n.sem.k);
    for (const c of n.children) kinds(c, out);
  }
  return out;
};

describe("the pages' semantic tree (plan 4.7)", () => {
  it("renders every branch (the HTML is the tree's, byte for byte)", () => {
    const ctx = context();
    for (const c of [ctx, { ...ctx, pictures: false }, { ...ctx, writing: undefined, report: undefined, forYou: undefined, priority: undefined }]) {
      const ref = referencePage(c);
      expect(renderReference(c).html).toBe(ref.html);
      expect(renderOverview(c)).toBe(overviewPage(c).html);
    }
  });

  it("marks what each piece is: quotes, claims with every source they cite, problems and their solutions' origin", () => {
    const ref = referencePage(context());
    const c1 = ref.sections.find((s) => s.concept === "C1")!;
    const found = kinds(c1.tree);
    for (const k of ["section", "heading", "claim", "quote", "figure", "problem", "solution", "disclosure", "columns", "clip", "frame"]) expect(found, k).toContain(k);
    const sem = c1.semantic;
    expect(sem.version).toBe(1);
    const claim = sem.nodes.find((n) => n.k === "claim" && n.text.includes("converges"));
    expect(claim).toMatchObject({ k: "claim", sources: ["src-p1", "src-book"], units: ["p1", "book"] });
    const all = (ns: SemNode[]): SemNode[] => ns.flatMap((n) => [n, ...all(n.children ?? [])]);
    const q1 = all(sem.nodes).find((n) => n.k === "problem" && n.unit === "q1");
    expect(q1).toMatchObject({ source: "src-q1", cite: "notes.pdf, p. 3", title: "Q1 · 4 marks · past year", marks: 4, pastYear: true });
    // Its solution, folded under it, from the paired answer file.
    expect(q1?.children?.find((n) => n.k === "solution")).toMatchObject({ source: "ans", cite: "answers.pdf, p. 2", open: false });
    // A sentence's source is in a drop-down right under it, not left for the end of the section.
    const cited = all(sem.nodes).filter((n) => n.k === "disclosure" && n.role === "source");
    expect(cited.flatMap((n) => (n.children ?? []).map((c) => (c as { unit?: string }).unit))).toContain("p1");
    // What's inside a fold is nested in it: the sources the writing didn't use, folded.
    const more = all(sem.nodes).find((n) => n.k === "disclosure" && n.role === "more");
    expect(more?.children?.map((n) => (n as { unit?: string }).unit)).toEqual(["orig", "orig2", "clip2"]);
    const clip = all(sem.nodes).find((n) => n.k === "clip");
    expect(clip).toMatchObject({ unit: "clip", t: 754, watch: "/watch/m/clip?t=754" });
  });

  it("gives the AI the page's text with whose words are whose, and what's folded", () => {
    const sem = referencePage(context()).sections.find((s) => s.concept === "C1")!.semantic;
    const text = semanticText(sem);
    expect(text).toContain("## Convergence (C1)");
    expect(text).toMatch(/> Quote p1\.\n> — notes\.pdf, p\. 3/);
    expect(text).toContain("[Written by AI from notes.pdf, p. 3; epp.pdf, p. 513] A series **converges** when $S_n$ settles.");
    expect(text).toContain("[Folded: Solution]");
    expect(text).toContain("Use the ratio test.");
    // The tidied clip, not the transcript's fillers; the verbatim copy is folded.
    expect(text).toContain("So the series converges.");
    expect(semanticText(sem)).toBe(sem.text);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(referencePage(context()).sections)).toBe(JSON.stringify(referencePage(context()).sections));
  });
});
