// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { courseEvidenceFile, isEvidenceRequest, EVIDENCE_PROMPT_TEXT, knownEvidence, sourceAuthority, splitEvidenceCheck, splitSourceComparison, verifyCitations } from "@/lib/evidence-check";
import { DEFAULT_PROMPTS } from "@/lib/prompts";
import { newEntity, putEntities } from "@/lib/store";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Checking an explanation against course evidence (FT-028), and the lecturer's convention first when
// sources disagree (FT-029): a proof that silently assumes symmetry, a course whose Reference defines
// relations (lecture notes) and paths (a textbook disagreeing with the lecturer).

const COURSE = "ma1521";
const reference = `<section data-concept="C5.1">
  <figure class="quote" data-source="src-tb"><blockquote>In some books a path may repeat vertices.</blockquote><figcaption>Rosen, §10.4</figcaption></figure>
  <figure class="quote" data-source="src-notes"><blockquote>A relation R on A is symmetric if xRy implies yRx. An equivalence relation is reflexive, symmetric and transitive.</blockquote><figcaption>L05 notes.pdf, p. 12</figcaption></figure>
  <figure class="quote" data-source="src-tut"><blockquote>Tutorial 5: show a relation is an equivalence relation by checking each property.</blockquote><figcaption>Tutorial 5.pdf, p. 1</figcaption></figure>
</section>`;

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", COURSE, "", { name: "MA1521", createdAt: 0, course: { code: "MA1521" } }, COURSE),
    newEntity("notebook", "ref", "", { title: "Week 5 Reference", createdAt: 0, folderId: COURSE }, "ref"),
    newEntity("section", "ref", "", { order: 0, blocks: [], template: "plain", createdAt: 0, html: { body: reference, css: "", concept: "C5.1" } }, "ref-s1"),
    newEntity("notebook", "proof", "", { title: "My proofs", createdAt: 0, folderId: COURSE }, "proof"),
    newEntity("section", "proof", "", { order: 0, blocks: [{ type: "markdown", text: "Let R be reflexive and transitive. Since xRy we get yRx, so R is an equivalence relation." }], template: "plain", createdAt: 0 }, "proof-s1"),
    newEntity("source", COURSE, "", { name: "L05 notes.pdf", path: "Week 5/L05 notes.pdf", class: "readable", origin: "folder", fingerprint: "a", size: 1, modifiedAt: 0, state: "processed", addedAt: 0, seenAt: 0 }, "src-notes"),
    newEntity("source", COURSE, "", { name: "Rosen.pdf", path: "Textbooks/Rosen.pdf", class: "readable", origin: "folder", fingerprint: "b", size: 1, modifiedAt: 0, state: "processed", addedAt: 0, seenAt: 0 }, "src-tb"),
    newEntity("source", COURSE, "", { name: "Tutorial 5.pdf", path: "Tutorials/Tutorial 5.pdf", class: "problem", origin: "folder", fingerprint: "c", size: 1, modifiedAt: 0, state: "processed", addedAt: 0, seenAt: 0 }, "src-tut"),
  ]);
});

describe("the evidence sent", () => {
  it("has the course's definitions with their source ids and authority, lecturer's first", async () => {
    const f = await courseEvidenceFile("proof");
    expect(f.path).toBe("course-evidence.md");
    const passages = f.text!.split("\n").filter((l) => l.startsWith("- [source:"));
    expect(passages.map((l) => /\[source:([^\]]+)\] \[(\w+)\]/.exec(l)!.slice(1))).toEqual([["src-notes", "Lecturer"], ["src-tut", "Course"], ["src-tb", "Textbook"]]);
    expect(passages[0]).toContain("A relation R on A is symmetric if xRy implies yRx");
    expect(passages[0]).toContain("(C5.1)");
    expect(f.text).toContain("padsync-evidence-check");
    expect(f.text).toMatch(/use the lecturer's/);
  });

  it("outside a course, checks against the notebook itself and says so", async () => {
    await putEntities([newEntity("notebook", "loose", "", { title: "Loose", createdAt: 0 }, "loose"), newEntity("section", "loose", "", { order: 0, blocks: [{ type: "markdown", text: "My proof." }], template: "plain", createdAt: 0 }, "loose-s1")]);
    const f = await courseEvidenceFile("loose");
    expect(f.text).toContain("No course sources linked — checked against this notebook only.");
    expect(f.text).toContain("My proof.");
  });

  it("recognises the former course prompt and explicit requests without triggering on the study defaults", () => {
    expect(DEFAULT_PROMPTS.some((p) => isEvidenceRequest(p.text))).toBe(false);
    expect(isEvidenceRequest(EVIDENCE_PROMPT_TEXT)).toBe(true);
    expect(isEvidenceRequest("Can you check this proof against the course?")).toBe(true);
    expect(isEvidenceRequest("Explain this proof")).toBe(false);
  });
});

const reply = `Step 2 uses symmetry, which your hypotheses don't give.

\`\`\`padsync-evidence-check
[{"step":"Since xRy we get yRx","status":"missing_assumption","explanation":"Assumes R is symmetric; only reflexive and transitive are given.","citations":[{"kind":"pdf","page":12,"label":"L05 notes.pdf, p. 12","sourceId":"src-notes","concept":"C5.1","quote":"A relation R on A is symmetric if xRy implies yRx."},{"kind":"pdf","page":3,"label":"Some lecture","sourceId":"made-up"}]},
 {"step":"R is reflexive","status":"supported","explanation":"Given.","citations":[]}]
\`\`\``;

describe("the check's findings", () => {
  it("flags the step that assumes symmetry and links the definition; an invented source is unverified", async () => {
    const { text, findings } = splitEvidenceCheck(reply);
    expect(text).toBe("Step 2 uses symmetry, which your hypotheses don't give.");
    expect(findings.map((f) => [f.step, f.status])).toEqual([["Since xRy we get yRx", "missing_assumption"], ["R is reflexive", "supported"]]);
    const checked = verifyCitations(findings, await knownEvidence("proof"));
    expect(checked[0].citations.map((c) => [c.label, c.verified])).toEqual([["L05 notes.pdf, p. 12", true], ["Some lecture", false]]);
    expect(checked[0].citations[0].anchor).toMatchObject({ kind: "pdf", page: 12, sourceId: "src-notes" });
    // Unfinished or broken: no findings, never an error.
    expect(splitEvidenceCheck("x\n```padsync-evidence-check\n[{\"st").findings).toEqual([]);
  });

  it("shows the flagged step, the linked definition, and the unverified reference", async () => {
    const { EvidenceCheckCard } = await import("@/components/chat/EvidenceCards");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(EvidenceCheckCard, { findings: splitEvidenceCheck(reply).findings, notebookId: "proof" })));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(host.textContent).toContain("1 step flagged");
    const flagged = host.querySelector('[data-evidence-status="missing_assumption"]')!;
    expect(flagged.textContent).toContain("Missing assumption");
    expect(flagged.textContent).toContain("Since xRy we get yRx");
    const link = flagged.querySelector<HTMLButtonElement>("button.citation-chip")!;
    expect(link.textContent).toBe("L05 notes.pdf, p. 12");
    expect(flagged.querySelector("[data-unverified-citation]")!.textContent).toBe("Unverified reference: Some lecture");
    let opened: unknown = null;
    window.addEventListener("padsync:citation", (e) => (opened = (e as CustomEvent).detail), { once: true });
    link.click();
    expect(opened).toMatchObject({ origin: "chat", anchor: { sourceId: "src-notes", page: 12 } });
    await act(async () => root.unmount());
  });
});

describe("conflicting sources (FT-029)", () => {
  it("knows whose word a source is, unless the Sources page says otherwise", () => {
    expect(sourceAuthority({ path: "Week 5/L05 notes.pdf", class: "readable", origin: "folder" })).toBe("lecturer");
    expect(sourceAuthority({ path: "Textbooks/Rosen.pdf", class: "readable", origin: "folder" })).toBe("textbook");
    expect(sourceAuthority({ path: "Tutorials/Tutorial 5.pdf", class: "problem", origin: "folder" })).toBe("course");
    expect(sourceAuthority({ path: "x.mp4", class: "video", origin: "panopto" })).toBe("lecturer");
    expect(sourceAuthority({ path: "Textbooks/Rosen.pdf", class: "readable", origin: "folder", authority: "lecturer" })).toBe("lecturer");
  });

  it("uses the lecturer's convention by default, whichever side the model put first, and shows both", async () => {
    const out = `A path here can't repeat vertices.\n\n\`\`\`padsync-source-comparison\n{"topic":"What a path may repeat","default":{"authority":"textbook","says":"A path may repeat vertices.","citation":{"kind":"pdf","page":640,"label":"Rosen, §10.4","sourceId":"src-tb"}},"alternative":{"authority":"lecturer","says":"A path never repeats a vertex.","citation":{"kind":"pdf","page":12,"label":"L05 notes.pdf, p. 12","sourceId":"src-notes"}},"difference":"The lecturer's path is the textbook's simple path."}\n\`\`\``;
    const { text, comparison } = splitSourceComparison(out);
    expect(text).toBe("A path here can't repeat vertices.");
    expect(comparison!.default.authority).toBe("lecturer");
    expect(comparison!.alternative.authority).toBe("textbook");
    const { SourceComparisonCard } = await import("@/components/chat/EvidenceCards");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(SourceComparisonCard, { comparison: comparison! })));
    const sides = [...host.querySelectorAll("[data-comparison-side]")].map((s) => s.textContent);
    expect(sides[0]).toMatch(/^Used here · Lecturer/);
    expect(sides[0]).toContain("L05 notes.pdf, p. 12");
    expect(sides[1]).toMatch(/^Also in your sources · Textbook/);
    expect(host.textContent).toContain("simple path");
    await act(async () => root.unmount());
  });
});
