import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkComposed, clusterUnits, evidenceFor, sameFormula } from "../bridge/compose";
import { agree, figureNotes, likeness, mathsOf, matchesTextLayer, needsPageImage, readAsPicture, skeleton, transcribeBatch, repeatedLines } from "../bridge/math-pages";
import { joinAnswers, overlap, pairKey, pairSources, questionLabel } from "../bridge/pairs";
import { byPriority, conceptMap, inline, markdown, renderOverview, renderReference, type PageUnit } from "../bridge/pages";
import { runPipeline, type AgentTask, type Concept, type PipelineRequest } from "../bridge/pipeline";

// Course material v2 (docs/developer/10-courses-and-pipeline.md): maths read from page images, answers joined from their own
// files, near-duplicates folded, and the week's writing laid out between the sources.

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// MA1521's Complex Number Primer as the PDF's text layer gives it (fractions flattened, exponents
// and spaces lost), and a faithful transcription of the same page.
const LAYER = `Complex Number Primer Conjugate and Modulus
Example 2
Evaluate 6 + 3i 10 + 8i .
Solution
z2 = 10 − 8i |z2|2 = 102 + 82 = 164
Thequotient is then,
6 + 3i
10 + 8i = (6 + 3i) (10 − 8i) 164 = 60 − 48i + 30i − 24i2 164 = 21 41 − 9 82 i
Hereare some morenice facts about themodulusof a complexnumber.
© August 2026 Paul Dawkins – 13 –`;
const GOOD = String.raw`**Example 2** Evaluate \(\frac{6 + 3i}{10 + 8i}\).

**Solution**
\[\bar z_2 = 10 - 8i \qquad |z_2|^2 = 10^2 + 8^2 = 164\]
The quotient is then,
\[\frac{6 + 3i}{10 + 8i} = \frac{(6 + 3i)(10 - 8i)}{164} = \frac{60 - 48i + 30i - 24i^2}{164} = \frac{21}{41} - \frac{9}{82} i\]
Here are some more nice facts about the modulus of a complex number.`;

describe("reading maths from the page image", () => {
  it("knows which pages lost their maths", () => {
    expect(needsPageImage(LAYER)).toBe(true);
    expect(needsPageImage("A relation R on A is an equivalence relation if it is reflexive, symmetric and transitive.")).toBe(false);
  });

  it("holds a transcription's words to the text layer, which can't be trusted with the maths", () => {
    expect(skeleton(String.raw`\frac{21}{41} - 10^2`, true)).toBe("2141-102");
    expect(matchesTextLayer(LAYER, GOOD)).toBe(true);
    // A formula the layer turned to noise doesn't count against a faithful reading.
    expect(matchesTextLayer("The following equations define w implicitly.\nFind dw in terms of all the variables.\na) 1\nb) ư= + 2U₴ + 3г= = 10\nt", String.raw`The following equations define \(w\) implicitly. Find \(dw\) in terms of all the variables. a) \(\frac{1}{w} = \frac{1}{t}\) b) \(u^2 + 2v^2 + 3w^2 = 10\)`)).toBe(true);
    expect(matchesTextLayer(LAYER, GOOD.replace("Here are some more nice facts about the modulus of a complex number.", ""))).toBe(false);
    expect(matchesTextLayer(LAYER, "Complex quotients: multiply by the conjugate.")).toBe(false);
  });

  it("trusts the maths only when two readings agree on every digit and sign", () => {
    expect(agree(GOOD, GOOD.replace("\\qquad", "\\quad").replace("**Solution**", "Solution"))).toBe(true);
    expect(agree(GOOD, GOOD.replace("60 - 48i", "60 + 48i"))).toBe(false);
    expect(agree(GOOD, GOOD.replace(String.raw`\frac{9}{82}`, String.raw`\frac{9}{84}`))).toBe(false);
    expect(agree("x > 0", "x 0")).toBe(false);
    expect(agree("x^2", "x2")).toBe(false);
    expect(agree("x_1", "x^1")).toBe(false);
    expect(agree("\\frac{1}{2}", "12")).toBe(false);
    expect(agree("\\overline{A}", "A")).toBe(false);
    expect(agree("a \\ne b", "a \\neq b")).toBe(true);
    expect(agree("A \\cap B", "A \\cup B")).toBe(false);
    expect(mathsOf(String.raw`\(x^2 \leq 10\)`)).toBe("2≤10");
    expect(likeness("the quotient is", "the quotent is")).toBeGreaterThan(0.9);
  });

  it("keeps a slide whose words are mostly the names of functions with a bound under them", () => {
    const layer = "Slopes\nQ2. Find the slope of g(x) = 3x2.\nSolution:\nlim g(x + h) − g(x) h h→0\n= lim 3(x + h)2 − 3x2 h h→0\n= lim 6xh + 3h2 h h→0\n= lim (6x + 3h) h→0\n= 6x.\n7";
    const slide = String.raw`**Q2.** Find the slope of \(g(x) = 3x^2\).

**Solution:**
\[\lim_{h\to 0}\frac{g(x+h)-g(x)}{h}=\lim_{h\to 0}\frac{3(x+h)^2-3x^2}{h}=\lim_{h\to 0}\frac{6xh+3h^2}{h}=\lim_{h\to 0}(6x+3h)=6x.\]`;
    expect(skeleton(String.raw`\lim_{h\to 0} \log_2 n`, true)).toBe("limh0log2n");
    expect(matchesTextLayer(layer, slide)).toBe(true);
    // Another slide's words still don't pass for this one's.
    expect(matchesTextLayer(layer, slide.replace("Find the slope of", "Sketch every turning point and asymptote of"))).toBe(false);
  });

  it("reads the same formula written another way as the same, and a figure's description as nobody's maths", () => {
    const same = (a: string, b: string) => agree(GOOD + a, GOOD + b);
    for (const [a, b] of [
      [String.raw`\(\lim_{x\to 0} x\)`, String.raw`\(\lim _{x\to 0} x\)`], [String.raw`\(\sum_{i=1}^n i\)`, String.raw`\(\sum _{i=1}^n i\)`],
      [String.raw`\(\frac12\)`, String.raw`\(\dfrac12\)`], [String.raw`\(\log_2 n\)`, String.raw`\(\log _2 n\)`],
      ["\n\n[Figure: a curve with 2 tangents]", "\n\n[Figure: two lines touch a curve on [0, 3]]"],
    ]) expect(same(a, b)).toBe(true);
    for (const [a, b] of [
      [String.raw`\(\lim_{x\to 0} x\)`, String.raw`\(\lim_{x\to 1} x\)`], [String.raw`\(\sum_{i=1}^n i\)`, String.raw`\(\prod_{i=1}^n i\)`],
      [String.raw`\(\log_2 n\)`, String.raw`\(\log_3 n\)`], [String.raw`\(\log_2 n\)`, String.raw`\(\ln 2n\)`],
      ["\n\n[Figure: a curve] So 2 < 3.", "\n\n[Figure: a curve] So 3 < 2."],
    ]) expect(same(a, b)).toBe(false);
    expect(figureNotes("Text\n[Figure: a curve on [0, 3] with a tangent]\nmore [Figure:  ] [figure: an\n  arrow]")).toEqual(["a curve on [0, 3] with a tangent", "an arrow"]);
  });

  it("gives Balanced's writer a page as a picture when its text can't carry it", () => {
    expect(readAsPicture("Plain words on a page.")).toBe(false);
    expect([readAsPicture("Plain words on a page.", true), readAsPicture("Plain words on a page.", false, true), readAsPicture(" \n"), readAsPicture(LAYER)]).toEqual([true, true, true, true]);
  });

  it("reads each page twice, settles a disagreement with a third reading, and drops what never agrees", async () => {
    const asked: string[][] = [];
    const flip = GOOD.replace("60 - 48i", "60 + 48i");
    const readings = [
      { "page-1.jpg": GOOD, "page-2.jpg": "Plain words on a page.", "page-3.jpg": GOOD },
      { "page-1.jpg": flip, "page-2.jpg": "Plain words on a page.", "page-3.jpg": flip },
      { "page-1.jpg": GOOD, "page-3.jpg": GOOD.replace("60 - 48i", "61 - 48i") },
    ];
    const agent: AgentTask = async ({ images }) => {
      asked.push(images ?? []);
      return readings[asked.length - 1];
    };
    const out = await transcribeBatch(agent, { "page-1.jpg": new Uint8Array([1]), "page-2.jpg": new Uint8Array([2]), "page-3.jpg": new Uint8Array([3]) }, [LAYER, "Plain words on a page.", LAYER]);
    expect(asked).toEqual([["page-1.jpg", "page-2.jpg", "page-3.jpg"], ["page-1.jpg", "page-2.jpg", "page-3.jpg"], ["page-1.jpg", "page-3.jpg"]]);
    expect(out).toEqual({ "page-1.jpg": GOOD, "page-2.jpg": "Plain words on a page." });
  });
});

describe("answers in their own files", () => {
  it("pairs question and answer files the way both courses name them", () => {
    const files = [
      "Tutorials/tut05qns.pdf", "Tutorials/tut05ans_post.pdf", "Lectures/MA1521 L1 Week 05 Mon qns.pdf", "Lectures/MA1521 L1 Week 05 Mon solns.pdf",
      "Lectures (L2 group)/L2 Week 05 1st (Tue) qns.pdf", "Lectures (L2 group)/L2 Week 05 1st (Tue) soln.pdf",
      "Past papers/Midterms/2024s1 midterm24s1_qns.pdf", "Past papers/Midterms/2024s1 midterm24s1_answer_sheet_ans.pdf", "Past papers/Midterms/2024s1 midterm24s1_answer_sheet_blank.pdf",
      "Assignments/assign1_26s1_qns.pdf", "Assignments/assign1_26s1_ans_post.pdf", "Other/tut05ans_post.pdf", "Lectures/Lecture05_SetTheory_full.pdf",
    ];
    const pairs = pairSources(files.map((p) => ({ id: p, path: p })));
    expect([...pairs].map(([a, q]) => [q.split("/").pop(), a.split("/").pop()])).toEqual([
      ["tut05qns.pdf", "tut05ans_post.pdf"],
      ["MA1521 L1 Week 05 Mon qns.pdf", "MA1521 L1 Week 05 Mon solns.pdf"],
      ["L2 Week 05 1st (Tue) qns.pdf", "L2 Week 05 1st (Tue) soln.pdf"],
      ["2024s1 midterm24s1_qns.pdf", "2024s1 midterm24s1_answer_sheet_ans.pdf"],
      ["assign1_26s1_qns.pdf", "assign1_26s1_ans_post.pdf"],
    ]);
    // A blank answer sheet is neither, and an answer file in another folder pairs with nothing.
    expect(pairKey("x/midterm24s1_answer_sheet_blank.pdf")).toBeNull();
    expect(["Tutorial 5 Q2(b)", "Week 05 Mon Q4(a)", "Question 3", "Exercise 4"].map(questionLabel)).toEqual(["2b", "4a", "3", "4"]);
  });

  const problem = (title: string, quote: string, solution?: string): PageUnit => ({
    id: title, title, quote, solution, kind: "problem", concepts: ["C1"], sourceId: solution ? "a" : "q",
    sourceName: "tutorial.pdf", sourcePath: "tutorial.pdf", sourceClass: "problem",
  });
  const partners = new Map([["a", "q"]]);
  it("preserves dotted numbers and nested parts, and never attaches a conflicting formula", () => {
    expect(["Q01.9", "Q01.10", "Q1.2(b)(ii)", "Q2a", "Q2(b)"].map(questionLabel))
      .toEqual(["01.9", "01.10", "1.2b(ii)", "2a", "2b"]);
    const text = "Let f(x) = x^3 + x^2 tan x. Find f'(x).";
    const nine = problem("Q01.9", text);
    const question = problem("Q01.10", "Q01.10. " + text);
    const answer = problem("Q01.10", "**Q01.10.** " + text.replace("tan", "\\sin"), "Different answer");
    const warnings: string[] = [];
    joinAnswers([nine, question, answer], partners, m => warnings.push(m));
    expect([nine.solution, question.solution]).toEqual([undefined, undefined]);
    expect(warnings[0]).toContain("Q01.10");
    const correct = problem("Q01.10", text.replace("tan", "\\tan"), "Correct answer");
    joinAnswers([nine, question, correct], partners);
    expect(nine.solution).toBeUndefined();
    expect(question.solution).toBe("Correct answer");
  });

  it("does not guess between copies, conflicting headings, signs, or incomplete answer fragments", () => {
    const text = "Differentiate x2 + x with respect to x.";
    for (const answers of [
      [problem("Q1", text, "One"), problem("Q1", text, "Two")],
      [problem("Q1", "Q2. " + text, "Two")],
      [problem("Q1", text.replace("+", "-"), "Other sign")],
      [problem("Q1", text, "Solution. By the quotient rule,")],
      [problem("Q2", text, "Wrong number")],
    ]) {
      const question = problem("Q1", text);
      joinAnswers([question, ...answers], partners);
      expect(question.solution).toBeUndefined();
    }
    const a = problem("Q1", text, "An answer");
    const b = problem("Q1", text), c = problem("Q1", text);
    joinAnswers([a, b, c], partners);
    expect([b.solution, c.solution]).toEqual([undefined, undefined]);
  });

  it("gives a problem the solution of the answer file's copy, by number or wording, and folds the copy away", () => {
    const u = (o: Partial<PageUnit>): PageUnit => ({ id: o.id!, kind: "problem", concepts: ["C1"], quote: "", sourceId: "q", sourceName: "tut05qns.pdf", sourcePath: "tut05qns.pdf", sourceClass: "problem", ...o });
    const units = [
      u({ id: "q1", title: "Tutorial 5 Q1", quote: "Show that congruence mod 3 is an equivalence relation on the integers." }),
      u({ id: "q2", title: "Tutorial 5 Q2", quote: "Prove that the relation R defined by a R b iff a divides b is a partial order." }),
      u({ id: "a2", title: "Q2", quote: "Prove that the relation R defined by a R b iff a divides b is a partial order.", solution: "Reflexive: a | a. Antisymmetric: …", sourceId: "a", sourceName: "tut05ans_post.pdf", page: 2 }),
      u({ id: "a1", title: "Question 1", quote: "Show that congruence modulo 3 is an equivalence relation on the integers Z.", solution: "Reflexive since 3 | 0 …", sourceId: "a", sourceName: "tut05ans_post.pdf", page: 1 }),
    ];
    const folded = joinAnswers(units, new Map([["a", "q"]]));
    expect([...folded].map((x) => x.id).sort()).toEqual(["a1", "a2"]);
    expect(units[0]).toMatchObject({ solution: "Reflexive since 3 | 0 …", solutionFrom: { sourceId: "a", sourceName: "tut05ans_post.pdf", page: 1 } });
    expect(units[1].solution).toBe("Reflexive: a | a. Antisymmetric: …");
    expect(overlap("a b c d e f", "x a b c d e")).toBeGreaterThan(0.5);
  });

  it("shows the paired file's solution under the problem, when the pages are made", async () => {
    const root = await mkdtemp(join(tmpdir(), "padsync-pairs-"));
    const Q = "Tutorial 5\n\nQ1. Show that congruence mod 3 is an equivalence relation.";
    const A = "Tutorial 5 answers\n\nQ1. Show that congruence mod 3 is an equivalence relation.\n\nAnswer: reflexive since 3 | 0; symmetric since …";
    await mkdir(join(root, "C", "Tutorials"), { recursive: true });
    await writeFile(join(root, "C", "Tutorials", "tut05qns.md"), Q);
    await writeFile(join(root, "C", "Tutorials", "tut05ans_post.md"), A);
    const tree: Concept[] = [{ id: "C1", label: "Equivalence relations", week: 5 }];
    const agent: AgentTask = async ({ files }) => {
      const text = String(files["source.txt"] ?? "");
      return text.includes("answers")
        ? { units: [{ kind: "problem", concepts: ["C1"], title: "Q1", quote: "Show that congruence mod 3 is an equivalence relation.", solution: "reflexive since 3 | 0; symmetric since …" }] }
        : { units: [{ kind: "problem", concepts: ["C1"], title: "Tutorial 5 Q1", quote: "Show that congruence mod 3 is an equivalence relation." }] };
    };
    const req: PipelineRequest = {
      version: 1, course: "C", step: "process", concepts: tree, weeks: [{ n: 5 }], commentary: false,
      sources: [
        { id: "q", path: "Tutorials/tut05qns.md", name: "tut05qns.md", fingerprint: sha(Q), class: "problem", state: "new", modifiedAt: 1 },
        { id: "a", path: "Tutorials/tut05ans_post.md", name: "tut05ans_post.md", fingerprint: sha(A), class: "problem", state: "new", modifiedAt: 1 },
      ],
    };
    const r = await runPipeline(req, { root, agent, extract: async (f) => [await readFile(f, "utf8")], progress: () => {} });
    const ref = r.pages.find((p) => p.kind === "reference")!.html;
    // Once in its section, once in full in the week's review: never only its title there.
    expect(ref.match(/class="problem"/g)).toHaveLength(2);
    expect(ref).toContain('<details class="solution" data-source="a"><summary>Solution</summary><blockquote><p>reflexive since 3 | 0; symmetric since …</p></blockquote><p class="cite">tut05ans_post.md</p></details>');
    expect(r.pages[0].solutions.C1).toContain("reflexive since 3 | 0");
  });
});

describe("the week's writing", () => {
  const tree = new Map<string, Concept>([["C1", { id: "C1", label: "Equivalence relations", week: 5 }], ["C0", { id: "C0", label: "Relations", week: 4 }]]);
  const unit = (o: Partial<PageUnit>): PageUnit => ({ id: o.id!, kind: "passage", concepts: ["C1"], quote: "", sourceId: "s", sourceName: "L06.pdf", sourcePath: "Lectures/L06.pdf", sourceClass: "readable", ...o });
  const SLIDE = "A relation R on a set A is an equivalence relation if and only if R is reflexive, symmetric and transitive on the set A.";

  it("folds near-duplicates under the course's own copy, naming the others", () => {
    const kept = clusterUnits([
      unit({ id: "book", quote: SLIDE, sourceId: "b", sourceName: "Epp.pdf", sourcePath: "Textbooks/Epp.pdf" }),
      unit({ id: "l1", quote: SLIDE, page: 4 }),
      unit({ id: "l2", quote: `${SLIDE} (L2 group)`, sourceId: "l2", sourceName: "L2 Week 5.pdf", sourcePath: "Lectures (L2 group)/L2 Week 5.pdf", page: 9 }),
      unit({ id: "other", quote: "Think of an equivalence relation as sorting the set into bins: two things are related when they land in the same bin." }),
    ]);
    expect(kept.map((u) => u.id)).toEqual(["l2", "other"]);
    expect(kept[0].alsoIn?.map((a) => a.id).sort()).toEqual(["book", "l1"]);
  });

  // PS-009: the same groups as comparing every pair from scratch, with each quote's words read once.
  it("clusters exactly like the pairwise reference across mixed fixtures", () => {
    const reference = (units: PageUnit[]) => {
      const sorted = [...units].sort((a, b) => byPriority(a, b) || b.quote.length - a.quote.length);
      const kept: PageUnit[] = [];
      for (const u of sorted) {
        if (u.kind === "figure" || u.kind === "problem" || u.kind === "exercise" || u.quote.length < 60) {
          kept.push(u);
          continue;
        }
        const same = kept.find((k) => k.kind === u.kind && k.t === undefined === (u.t === undefined) && k.quote.length >= 60 && overlap(k.quote, u.quote) >= 0.7 && sameFormula(k.quote, u.quote));
        if (same) (same.alsoIn ??= []).push({ id: u.id, sourceId: u.sourceId, sourceName: u.sourceName, page: u.page, t: u.t });
        else kept.push({ ...u, alsoIn: undefined });
      }
      return kept;
    };
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const words = "relation set reflexive symmetric transitive class partition element map function proof lemma theorem graph \\alpha order".split(" ");
    const sentence = (n: number) => Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" ");
    for (let fixture = 0; fixture < 30; fixture++) {
      const base = Array.from({ length: 6 }, () => sentence(14 + Math.floor(rand() * 10)));
      const units: PageUnit[] = Array.from({ length: 24 }, (_, i) => {
        const b = base[Math.floor(rand() * base.length)];
        // Exact copies, near copies around the 0.7 line, short quotes, figures, problems, recordings.
        const cut = Math.floor(rand() * 4);
        const quote = rand() < 0.15 ? sentence(4) : cut ? `${b.split(" ").slice(cut * 2).join(" ")} ${sentence(cut * 2)}` : b;
        const kind = rand() < 0.1 ? "figure" : rand() < 0.1 ? "problem" : "passage";
        return unit({ id: `u${fixture}-${i}`, quote, kind, page: i, ...(rand() < 0.2 ? { t: i * 10 } : {}), ...(rand() < 0.3 ? { sourceId: "b", sourceName: "Epp.pdf", sourcePath: "Textbooks/Epp.pdf" } : {}) });
      });
      const strip = (us: PageUnit[]) => JSON.stringify(us);
      expect(strip(clusterUnits(units.map((u) => ({ ...u }))))).toBe(strip(reference(units.map((u) => ({ ...u })))));
    }
  });

  it("keeps only writing whose citations are real, and maps them to the units", () => {
    const ev = evidenceFor(tree.get("C1")!, [unit({ id: "u1", quote: SLIDE }), unit({ id: "p", kind: "problem", quote: "Show R is an equivalence relation.", solution: "…" })], tree);
    const dropped: string[] = [];
    const c = checkComposed({
      body: [{ t: "say", text: "Three properties.", cite: ["s1", "s9"] }, { t: "say", text: "No source.", cite: [] }, { t: "show", id: "s1" }, { t: "show", id: "s1" }, { t: "example", id: "p1" }],
      recall: [{ q: "Which three?", a: "Reflexive, symmetric, transitive.", cite: ["s1"] }, { q: "No answer", cite: ["s1"] }],
      problems: ["p7"],
    }, "C1", ev, dropped);
    expect(c.body).toEqual([{ t: "say", text: "Three properties.", cite: ["u1"] }, { t: "show", id: "u1" }, { t: "example", id: "p" }]);
    expect(c.recall).toHaveLength(1);
    // The worked example isn't listed again among the problems.
    expect(c.problems).toEqual([]);
    expect(dropped).toEqual(['C1: "No source.…" cites no source']);
  });

  it("renders transcribed Markdown and maths for KaTeX, and escapes the rest", () => {
    expect(markdown("# Example\n- **one** \\(x^2\\)\n- two\n\n| a | b |\n|---|---|\n| 1 | <2 |\n\nText *here*.")).toBe(
      '<p class="mdh"><strong>Example</strong></p><ul><li><strong>one</strong> \\(x^2\\)</li><li>two</li></ul><table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>&lt;2</td></tr></table><p>Text <em>here</em>.</p>',
    );
  });

  it("keeps maths and code spans exactly as written while emphasising the prose around them", () => {
    expect(inline("\\(a * b * c\\)")).toBe("\\(a * b * c\\)");
    expect(inline("\\[x * y * z\\] and **bold**")).toBe("\\[x * y * z\\] and <strong>bold</strong>");
    expect(inline("`**literal**` and `*em*` and `<tag>`")).toBe("<code>**literal**</code> and <code>*em*</code> and <code>&lt;tag&gt;</code>");
    expect(inline("$a * b * c$ with *real italic*")).toBe("$a * b * c$ with <em>real italic</em>");
    expect(inline("$$p * q * r$$ then *x*")).toBe("$$p * q * r$$ then <em>x</em>");
    expect(inline("costs $5 and *saves* $10")).toBe("costs $5 and <em>saves</em> $10");
    expect(inline("`$x$` is code, \\(a < b\\) is maths")).toBe("<code>$x$</code> is code, \\(a &lt; b\\) is maths");
    expect(inline("an `unclosed *tick* here")).toBe("an `unclosed <em>tick</em> here");
    expect(inline("<script>*x*</script>")).toBe("&lt;script&gt;*x*&lt;/script&gt;");
  });

  it("starts a new list when the marker kind changes", () => {
    // An answer that is a number, and a list that goes on from an earlier one or skips, keep their numbers.
    expect(markdown("2. The `\\` operator means \"divided into\".")).toBe('<p>2. The <code>\\</code> operator means &quot;divided into&quot;.</p>');
    expect(markdown("5. Cover the top row.\n6. Work upward.")).toBe('<ol start="5"><li>Cover the top row.</li><li>Work upward.</li></ol>');
    expect(markdown("1. One\n3. Three\n4. Four")).toBe('<ol><li>One</li><li value="3">Three</li><li>Four</li></ol>');
    expect(markdown("1. A\n2. B\n- C")).toBe("<ol><li>A</li><li>B</li></ol><ul><li>C</li></ul>");
    expect(markdown("- A\n* B\n1. C\n2) D")).toBe("<ul><li>A</li><li>B</li></ul><ol><li>C</li><li>D</li></ol>");
    expect(markdown("1. First item\n   wraps here\n  - bullet")).toBe("<ol><li>First item wraps here</li></ol><ul><li>bullet</li></ul>");
    expect(markdown("Text\n- a\n1. b\n\nAfter")).toBe("<p>Text</p><ul><li>a</li></ul><ol><li>b</li></ol><p>After</p>");
  });

  it("puts the week at a glance on the Overview: summary, map, what to refresh and where it's heading", () => {
    const units = new Map<string, PageUnit[]>([
      ["C1", [unit({ id: "u1", quote: SLIDE, concepts: ["C1", "C0"] }), unit({ id: "p", kind: "problem", title: "2024 midterm Q3", pastYear: true, marks: 6, quote: "Prove …", solution: "Use the definition of a relation.", sourceId: "pp", sourceName: "midterm24s1_qns.pdf", sourcePath: "Past papers/midterm24s1_qns.pdf", sourceClass: "problem" })]],
      ["C2", [unit({ id: "u2", quote: "Partitions.", concepts: ["C2"] })]],
    ]);
    const t = new Map(tree).set("C2", { id: "C2", label: "Partitions", week: 5 });
    const ctx = {
      course: "CS1231S", week: 5, concepts: [t.get("C1")!, t.get("C2")!], tree: t, units, byId: new Map([...units.values()].flat().map((u) => [u.id, u])),
      writing: { composed: new Map(), week: { summary: { text: "Relations that behave like equality.", cite: ["C1"] } }, rest: new Map(), alsoIn: new Map() },
      extras: { buildsOn: [{ id: "C0", week: 4, q: "What is a relation on A?", a: "A subset of A × A.", cite: ["u1"] }], heading: units.get("C1")![1], interleave: [], pastPapers: [{ id: "C1", papers: ["midterm24s1_qns"] }] },
    };
    const html = renderOverview(ctx);
    expect(html).toContain('<section data-concept="survey-w05" data-title="Week 5 at a glance">');
    expect(html).toContain("Relations that behave like equality.");
    expect(html).toContain("<svg");
    expect(conceptMap(ctx)).toContain("C0 Relations");
    expect(html).toContain("What is a relation on A?");
    expect(html).toContain("Where this is heading");
    const ref = renderReference(ctx).html;
    expect(ref).toContain("What past papers ask");
    expect(ref).toContain("midterm24s1_qns");
  });
});

describe("the text-layer check on slides", () => {
  const nav = "Relations on Sets Reflexivity, Symmetry and Transitivity Equivalence Relations Partial Order Relations";
  const slide = (body: string, n: number) => `${nav}\nDefinitions\n${n}\n${body}`;
  const body5 = "As the topic of relations is built on sets, definitions on sets, such as ordered pair, ordered tuple, Cartesian product, etc. will be referred to here.\nRecall: The Cartesian product of sets consists of all ordered pairs whose first element is in A and second element in B.";
  const pages = [1, 2, 3, 4, 5].map((n) => slide(n === 5 ? body5 : `Slide ${n} text about something else entirely, page ${n}.`, n));

  it("leaves out a deck's navigation bar, and matches a slide read in another order than its text layer", () => {
    const rep = repeatedLines(pages);
    const read = "Recall: The Cartesian product of sets consists of all ordered pairs whose first element is in \\(A\\) and second element in \\(B\\).\n\nAs the topic of relations is built on sets, definitions on sets, such as ordered pair, ordered tuple, Cartesian product, etc. will be referred to here.";
    expect(matchesTextLayer(pages[4], read, rep)).toBe(true);
    expect(matchesTextLayer(pages[4], read)).toBe(false);
  });

  it("accepts handwritten working the text layer doesn't have, and keeps a named function's letters", () => {
    const printed = "Solution: S is the level surface f(x, y, z) = 4,\nwhere f(x, y, z) = cos(πx) − x2y + exz + yz = 4.\nGiven the point P(0, 1, 2) on S.";
    const read = String.raw`**Solution:** \(S\) is the level surface \(f(x,y,z)=4\), where \(f(x,y,z)=\cos(\pi x)-x^2y+e^{xz}+yz\). Given the point \(P(0,1,2)\) on \(S\).` +
      String.raw`\[
abla f = \langle -\pi\sin(\pi x)-2xy+ze^{xz},\ -x^2+z,\ xe^{xz}+y
angle\]`.repeat(6) + String.raw`\[2x+2y+z=4\]`;
    expect(matchesTextLayer(printed, read)).toBe(true);
    expect(skeleton(String.raw`\cos v \cdot \ln(u \sin v)`, true)).toBe("cosvlnusinv");
  });

  it("still refuses a reading that leaves out a passage", () => {
    const rep = repeatedLines(pages);
    expect(matchesTextLayer(pages[4], "Recall: The Cartesian product of sets consists of all ordered pairs.", rep)).toBe(false);
  });
});

describe("adaptive maths reading", () => {
  const exact = "A sufficiently long passage describing an equivalence relation and the fundamental properties of its equivalence classes in a finite set. Many independent researchers documented their observations carefully.";
  const images = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => ["page-" + (i + 1) + ".jpg", new Uint8Array([i])]));
  it("omits the second call for a full, unambiguous match", async () => {
    const layer = exact.replace("passage describing", "passagedescribing").replace("researchers documented", "researchersdocumented");
    expect(needsPageImage(layer)).toBe(true);
    let calls = 0;
    const result = await transcribeBatch(async () => {
      calls++;
      return { "page-1.jpg": "**" + exact + "**" };
    }, images(1), [layer]);
    expect(calls).toBe(1);
    expect(result["page-1.jpg"]).toContain(exact);
  });
  it("still verifies scans, stacked fractions, bad glyphs, damaged exponents and altered signs in mixed batches", async () => {
    const layers = [exact, exact, exact + " ∑", exact + " x2 = 4", exact + " \uE001", exact + " x + y", exact + "\nx\ny\nz\nw"];
    const calls: string[][] = [];
    await transcribeBatch(async ({ images }) => {
      calls.push(images!);
      return Object.fromEntries(images!.map(n => [n, layers[Number(n.match(/\d+/)![0]) - 1].replace("+", "-")]));
    }, images(7), layers, { scanned: new Set([2]) });
    expect(calls).toEqual([Object.keys(images(7)), Object.keys(images(7)).slice(1)]);
  });
});
