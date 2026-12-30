// @vitest-environment jsdom
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseHtmlPage, renderHtmlBody, sanitizeHtml } from "@/lib/html-page";
import type { Block, Composed } from "../bridge/compose";
import { lessonDiagrams } from "../bridge/lesson-diagrams";
import { anglePair, compileSketch } from "../bridge/lesson-svg";
import { withoutSourceSemantic } from "../bridge/page-tree";
import { referencePage, overviewPage, type PageContext, type PageUnit } from "../bridge/pages";
import type { AgentTask } from "../bridge/pipeline";
import { canDirectJson, validExtraction } from "../bridge/pipeline-opt";

let cacheDir: string;
beforeEach(async () => { cacheDir = await mkdtemp(join(tmpdir(), "lesson-diagrams-")); });
afterEach(async () => { await rm(cacheDir, { recursive: true, force: true }); });

const topic = { id: "C1", label: "Vectors", week: 1 };
const unit: PageUnit = {
  id: "u19", kind: "figure", visual: "page", quote: "", page: 19, concepts: ["C1"],
  sourceId: "deck", sourceName: "Chapter 1.pdf", sourcePath: "Chapter 1.pdf", sourceClass: "readable",
};
const units = new Map([["u19", unit], ["answer", { ...unit, id: "answer", visual: "answer" as const }]]);
const say = (text: string) => ({ t: "say" as const, text, cite: ["u19"] });
const theorem = String.raw`**Theorem 1.2.8**

For nonzero vectors \(\mathbf u\) and \(\mathbf v\), the angle satisfies
\[\cos\theta=\frac{\mathbf u\cdot\mathbf v}{\|\mathbf u\|\|\mathbf v\|}.\]`;
const signs = "The dot product is positive below 90°, zero at 90°, and negative above 90°.";
const proposal = {
  id: "b1", caption: "The projection meets the axis at P.",
  shapes: [["line","ink",35,150,360,150], ["dash","blue",170,40,170,150], ["text","blue",170,170,"P"]],
};
const progress = () => {};
const options = (body: Block[], agent: AgentTask) => {
  const section: Composed = { concept: "C1", body, recall: [], problems: [] };
  return { composed: new Map([["C1", section]]), units, cacheDir, label: "Week 1",
    deps: { agent, progress }, warnings: [] as string[], cacheOnly: false };
};
const context = (composed: Map<string, Composed>): PageContext => ({
  course: "Course", week: 1, concepts: [topic], tree: new Map([[topic.id, topic]]),
  units: new Map([["C1",[unit]]]), byId: units, writing: { composed, week: {}, rest: new Map(), alsoIn: new Map() },
});

it("illustrates the checked cosine identity and sign cases in a saved reading, even without a source drawing or AI call", async () => {
  const agent = vi.fn<AgentTask>();
  const o = options([say(theorem), say(signs)], agent);
  const section = o.composed.get("C1")!;
  section.readings = [{ ...section, title: "Finding angles", topics: ["C1", "C2"], flexible: true }];
  const before = JSON.stringify(section);
  const { diagrams } = await lessonDiagrams(o);
  expect(diagrams.size).toBe(2);
  expect((await lessonDiagrams({ ...o, cacheOnly: true })).diagrams.size).toBe(2);
  expect(agent).not.toHaveBeenCalled();
  const ctx = { ...context(o.composed), diagrams };
  const lesson = referencePage(ctx);
  const root = document.createElement("div");
  root.innerHTML = renderHtmlBody(parseHtmlPage(lesson.html).sections[0].html!.body);
  const drawings = root.querySelectorAll("figure[data-lesson-diagram]");
  expect(drawings).toHaveLength(2);
  expect(drawings[0].querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 400 224");
  expect(drawings[0].querySelectorAll("path").length).toBeGreaterThanOrEqual(7);
  expect(drawings[0].textContent).toContain("‖v − u‖²");
  expect(drawings[0].textContent).toContain("‖u‖ ‖v‖ cos θ");
  expect(drawings[0].closest("[data-source]")?.getAttribute("data-source")).toBe("deck");
  expect(drawings[1].textContent).toContain("u · v < 0");
  expect(drawings[1].textContent).toContain("135°");
  expect(lesson.sections[0].semantic.text).toContain("AI diagram");
  expect(withoutSourceSemantic(lesson.sections[0].semantic, "deck").text).not.toContain("AI diagram");
  expect(lesson.solutions).toEqual({});
  expect(overviewPage(ctx).html).not.toContain("data-lesson-diagram");
  expect(referencePage({ ...ctx, pictures: false }).html).not.toContain("data-lesson-diagram");
  expect(JSON.stringify(section)).toBe(before);
  expect(anglePair("Theorem 1.2.8, angles between vectors")).toBeUndefined();
  expect(anglePair(String.raw`\cos \theta = \frac{a \cdot b}{\lVert a\rVert\,\lVert b\rVert}`)).toEqual({u:"a",v:"b"});
  expect(anglePair(String.raw`\cos\theta=\frac{a\cdot b}{\|b\|\|b\|}`)).toBeUndefined();
});

it("keeps mixed matrix indices legible without subscript fonts after Lesson sanitization", () => {
  const diagram = compileSketch({
    caption: "Compare the two entries.",
    shapes: [["box", "blue", 90, 30, 310, 80], ["text", "ink", 200, 55, "Aₘ₁ & B₂ₙ + Cᵢⱼ"]],
  });
  const root = document.createElement("div");
  root.innerHTML = sanitizeHtml(diagram!.svg);
  expect(root.querySelector("text")?.textContent).toBe("Am1 & B2n + Cij");
  const indices = root.querySelectorAll('tspan[font-size="12"][baseline-shift="-4"]');
  expect(Array.from(indices, t => t.textContent)).toEqual(["m1", "2n", "ij"]);
});

it("checks original sketches against visible prose, reuses decisions and only revisits changed text", async () => {
  const agent = vi.fn<AgentTask>(async task => {
    if (task.phase === "check") return { accept: ["d0"], reject: [] };
    return { diagrams: [proposal] };
  });
  const body: Block[] = [say("The perpendicular projection onto the horizontal axis is P."),
    say("The next step uses substitution."), { ...say("Private solution"), question: "Try this" },
    { ...say("Answer sheet"), cite: ["answer"] }, say("Already illustrated"), { t: "show", id: "u19" }];
  const o = options(body, agent);
  const estimate = { missing: [] as string[], checked: 0, unchecked: 0, pick: false, unknown: false };
  await lessonDiagrams({ ...o, cacheOnly: true, deps: { ...o.deps, estimate } });
  expect(estimate.missing).toEqual(["Lesson diagrams"]);
  expect(agent).not.toHaveBeenCalled();
  const first = await lessonDiagrams(o);
  expect(o.warnings).toEqual([]);
  expect(first.diagrams.size).toBe(1);
  const [write, check] = agent.mock.calls.map(([task]) => task);
  expect(write.files["illustrate.json"]).toContain("substitution");
  expect(write.files["illustrate.json"]).not.toMatch(/Private|Answer sheet|Already illustrated|Try this/);
  expect(check.files["diagrams.json"]).toContain("projection");
  expect(check.files["diagrams.json"]).not.toContain("substitution");
  for (const task of [write, check]) expect(canDirectJson("codex", false, task.files, task.images, task.phase)).toBe(true);
  expect(validExtraction({ diagrams: [proposal] }, "write")).toBe(true);
  const lesson = referencePage({ ...context(o.composed), diagrams: first.diagrams });
  expect(lesson.html.indexOf("data-lesson-diagram")).toBeLessThan(lesson.html.indexOf("substitution"));
  expect(lesson.html).toContain(proposal.caption);
  const restored = options(structuredClone(body), agent);
  const again = await lessonDiagrams(restored);
  expect(referencePage({ ...context(restored.composed), diagrams: again.diagrams }).html).toBe(lesson.html);
  body[0] = say("The projection onto this axis now has label P.");
  expect((await lessonDiagrams({ ...o, cacheOnly: true })).waiting).toBe(true);
  expect(agent).toHaveBeenCalledTimes(2);
  await lessonDiagrams(o);
  expect(agent.mock.calls[2][0].files["illustrate.json"]).not.toContain("substitution");
});

it("drops invalid geometry and markup, never publishes an unapproved sketch, and retries after a failed review", async () => {
  const agent = vi.fn<AgentTask>(async task => {
    if (task.phase === "check") return { accept: ["d0"], reject: [{ id: "d0", why: "wrong direction" }] };
    return { diagrams: [
      { ...proposal, caption: '<img onerror="bad">' },
      { ...proposal, shapes: [["line","ink",0,2,900,200]] },
      { ...proposal, shapes: [["script","ink",50,50], ["text","ink",50,75,"X"]] },
      { ...proposal, id: "b999" }, proposal, proposal,
    ] };
  });
  const o = options([say("Projection onto a line.")], agent);
  expect((await lessonDiagrams(o)).diagrams.size).toBe(0);
  expect(o.warnings.join(" ")).toMatch(/5 invalid.*withheld 1/);
  expect(agent.mock.calls[1][0].files["diagrams.json"]).not.toMatch(/script|onerror/);
  agent.mockResolvedValueOnce({ diagrams: [proposal] }).mockRejectedValueOnce(Error("review unavailable"));
  expect((await lessonDiagrams(o)).diagrams.size).toBe(0);
  expect(o.warnings.join(" ")).toContain("review unavailable");
  agent.mockResolvedValueOnce({ diagrams: [proposal] }).mockResolvedValueOnce({ accept: ["d0"], reject: [] });
  expect((await lessonDiagrams(o)).diagrams.size).toBe(1);
});
