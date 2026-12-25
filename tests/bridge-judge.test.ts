import { describe, expect, it } from "vitest";
import { agreement, checkJudgement, compareJudgements, judgeMeans, sectionsOf, type Judgement } from "../bridge/judge";
import { matchConcepts, scoreTree, stability, words } from "../bridge/tree-eval";

// The rubric judge (plan 0.2) and the concept-tree evaluation (plan 0.3): the code around the models.

const j = (scores: number[], why = ""): Judgement => Object.fromEntries(["factualAccuracy", "mathNotationIntegrity", "citationGrounding", "missingNuance", "coherence", "pitch"].map((k, i) => [k, { score: scores[i] as 0 | 1 | 2, why }])) as Judgement;

describe("the judge", () => {
  it("reads a Reference page's concept sections as the student reads them, sources marked", () => {
    const html = `<section data-concept="C5.1" data-title="C5.1 Equivalence &amp; partitions"><h2 data-frame>Equivalence</h2><div class="ai"><p>It bundles three properties.</p></div>
<figure class="quote" data-source="s"><p>R is reflexive, symmetric and transitive.</p><figcaption>Notes, p. 3</figcaption></figure>
<details class="made" data-frame><summary>How this section was made</summary><p>hidden</p></details><aside class="for-you" data-personal><p>yours</p></aside></section>
<section data-concept="review-w05" data-title="Review"><p>x</p></section>`;
    const [s, ...rest] = sectionsOf(html);
    expect(rest).toEqual([]);
    expect(s.concept).toBe("C5.1");
    expect(s.title).toBe("C5.1 Equivalence & partitions");
    expect(s.text).toContain("It bundles three properties.");
    expect(s.text).toContain("[SOURCE] R is reflexive, symmetric and transitive.");
    expect(s.text).toContain("— Notes, p. 3");
    expect(s.text).not.toContain("hidden");
    expect(s.text).not.toContain("yours");
  });

  it("keeps only well-formed judgements, and averages them", () => {
    const ok = { factualAccuracy: { score: 2, why: "fine" }, mathNotationIntegrity: { score: 1 }, citationGrounding: { score: 2 }, missingNuance: { score: 0, why: "drops n ≥ 1" }, coherence: { score: 2 }, pitch: { score: 2 } };
    const got = checkJudgement({ "C5.1": ok, "C5.2": { ...ok, pitch: { score: 3 } } }, ["C5.1", "C5.2", "C9"]);
    expect(Object.keys(got)).toEqual(["C5.1"]);
    expect(got["C5.1"].missingNuance).toEqual({ score: 0, why: "drops n ≥ 1" });
    expect(judgeMeans({ a: j([2, 2, 2, 2, 2, 2]), b: j([0, 1, 2, 1, 2, 2]) })).toMatchObject({ factualAccuracy: 1, mathNotationIntegrity: 1.5 });
  });

  it("is trusted only at 85% within one point over 20 scores, with every 0 a person gave caught", () => {
    const judge = { a: j([2, 2, 2, 2, 2, 2]), b: j([2, 1, 2, 2, 0, 2]), c: j([1, 1, 1, 1, 1, 1]), d: j([2, 2, 2, 2, 2, 2]) };
    const person = { a: { factualAccuracy: 2, mathNotationIntegrity: 2, citationGrounding: 2, missingNuance: 2, coherence: 2, pitch: 2 }, b: { factualAccuracy: 2, mathNotationIntegrity: 1, citationGrounding: 2, missingNuance: 2, coherence: 0, pitch: 2 }, c: { factualAccuracy: 2, mathNotationIntegrity: 1, citationGrounding: 1, missingNuance: 1, coherence: 1, pitch: 1 }, d: { factualAccuracy: 0, mathNotationIntegrity: 2, citationGrounding: 2, missingNuance: 2, coherence: 2, pitch: 2 } };
    const a = agreement(judge, person);
    expect(a.pairs).toBe(24);
    expect(a.missedZeros).toEqual(["d factualAccuracy"]);
    expect(a.trusted).toBe(false);
    const matched = { ...person, d: { ...person.d, factualAccuracy: 2 } };
    expect(agreement(judge, matched).trusted).toBe(true);
    // Losing a section must not make the judge look better by hiding a person's zero.
    expect(agreement(judge, { ...matched, omitted: { pitch: 0 } })).toMatchObject({
      pairs: 24, withinOne: 1, missing: ["omitted pitch"], missedZeros: ["omitted pitch"], trusted: false,
    });
    expect(agreement(judge, { ...matched, omitted: { pitch: 1 } }).trusted).toBe(false);
    expect(() => agreement(judge, { a: { pitch: 3 } })).toThrow("a pitch");
  });

  it("compares two judgements, naming the concepts that scored lower", () => {
    const r = compareJudgements({ a: j([2, 2, 2, 2, 2, 2]) }, { a: j([2, 2, 1, 2, 2, 2], "cites the wrong page") });
    expect(r.worse).toEqual(["a: citationGrounding 2 → 1 (cites the wrong page)"]);
    expect(r.lines.find((l) => l.includes("citationGrounding"))).toMatch(/^− /);
  });

  it("reports gaps on either side and only averages paired judgements", () => {
    const high = j([2, 2, 2, 2, 2, 2]), low = j([0, 0, 0, 0, 0, 0]);
    const r = compareJudgements({ a: high, b: low }, { a: high, c: high });
    expect(r).toMatchObject({ paired: 1, missingBefore: ["c"], missingAfter: ["b"], worse: [] });
    expect(r.lines.every(line => line.startsWith(" ") && !line.includes("0"))).toBe(true);
    expect(compareJudgements({ a: high }, { b: low }).lines).toEqual([]);
    expect(judgeMeans({})).toEqual({});
  });
});

describe("the concept-tree evaluation", () => {
  const ref = [
    { id: "C5", label: "Relations", week: 5 },
    { id: "C5.1", label: "Equivalence relations", parent: "C5" },
    { id: "C5.2", label: "Partitions of a set", parent: "C5" },
    { id: "C6", label: "Functions", week: 6 },
  ];
  it("matches labels by their words, each concept once", () => {
    expect([...words("Partitions of the Set")]).toEqual(["partition", "set"]);
    const m = matchConcepts(ref, [{ id: "C1", label: "Equivalence relation" }, { id: "C2", label: "Equivalence classes" }, { id: "C3", label: "Set partitions" }]);
    expect(m.map(([r, p]) => `${r.id}=${p.id}`)).toEqual(["C5.1=C1", "C5.2=C3"]);
  });

  it("scores recall, precision, weeks and shape, and lists what didn't match", () => {
    const proposed = [
      { id: "C1", label: "Relations", week: 5 },
      { id: "C1.1", label: "Equivalence relation", parent: "C1" },
      { id: "C2", label: "Functions", week: 7 },
      { id: "C3", label: "Graphs", week: 8 },
    ];
    const s = scoreTree(ref, proposed);
    expect(s).toMatchObject({ matched: 3, recall: 0.75, precision: 0.75, weekAccuracy: 0.667, perDepth: { 1: 3, 2: 1 }, perWeek: { 5: 2, 7: 1, 8: 1 } });
    expect(s.missed).toEqual(["C5.2 Partitions of a set"]);
    expect(s.extra).toEqual(["C3 Graphs"]);
  });

  it("measures how much repeated proposals agree", () => {
    expect(stability([ref, ref])).toBe(1);
    expect(stability([ref, ref.slice(0, 2), ref])).toBe(0.667);
  });
});
