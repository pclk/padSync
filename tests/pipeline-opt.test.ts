import { describe, expect, it } from "vitest";
import { packClaims, verifyPrompt } from "../bridge/compose";
import { agentCommand } from "../bridge/lib";
import { needsPageImage } from "../bridge/math-pages";
import { readingFiles } from "../bridge/reading-input";
import { selectBookPages } from "../bridge/book-outline";
import {
  buildDirectJsonPrompt,
  canDirectJson,
  INLINE_TEXT_MAX,
  parseJsonOutput,
  phaseEffortOptions,
  PIPELINE_SYSTEM_PROMPT,
  resolveMechanicalChoices,
  validExtraction,
} from "../bridge/pipeline-opt";

it("packs repeated topic fields only on reading calls and leaves saved task inputs intact", () => {
  const topics = Array.from({ length: 150 }, (_, i) => ({
    id: i ? "C1." + i : "C1", label: "A \"quoted\" topic ∫ " + i, parent: i ? "C1" : undefined, week: 1,
  }));
  const original = JSON.stringify(topics);
  const files = { "concepts.json": original, "source.txt": "Original words" };
  for (const phase of ["breakdown", "outline"]) {
    const compact = readingFiles(files, phase)["concepts.json"] as string;
    expect(compact.length).toBeLessThan(original.length * 0.75);
    expect(JSON.parse(compact)).toEqual({
      columns: ["id", "label", "parent", "week"],
      rows: topics.map(c => [c.id, c.label, c.parent ?? null, c.week]),
    });
  }
  expect(files["concepts.json"]).toBe(original);
  expect(readingFiles(files, "write")).toBe(files);
});

it("reuses complete textbook batches after an interruption and rejects gaps, damaged caches and changed inputs", async () => {
  const cache = new Map<string, unknown>();
  const pages = Array(121).fill("Heading");
  let calls = 0;
  const read = (tree = "A") => selectBookPages(pages, tree, async t => {
    calls++;
    const batch = JSON.parse(t.files["outline.json"] as string);
    if (calls === 2) return [];
    return [{ first: batch[0].page, last: batch.at(-1).page, relation: "prerequisite" }];
  }, () => {}, {
    load: async key => cache.get(key),
    save: async (key, value) => { cache.set(key, value); },
  });
  await expect(read()).rejects.toThrow("page ranges");
  expect(cache.size).toBe(1);
  expect((await read()).size).toBe(121);
  expect(calls).toBe(3);
  cache.set([...cache.keys()][0], [{ first: 2, last: 120, relation: "unrelated" }]);
  expect((await read()).size).toBe(121);
  expect(calls).toBe(4);
  pages[120] = "New heading";
  await read();
  expect(calls).toBe(5);
  await read("B");
  expect(calls).toBe(7);
});

describe("needsPageImage precision", () => {
  it("skips clean Unicode logic, sets, and simple equations", () => {
    expect(needsPageImage("Consider a statement of the form: ∀x∈D (P(x) → Q(x)).\n1. Its contrapositive is: ∀x∈D (~Q(x) → ~P(x)).")).toBe(false);
    expect(needsPageImage("g. ∃𝑥∈𝐴 ∃𝑦∈𝐵 (𝑥≠𝑦+1)\nTrue. Example: 𝑥=1, 𝑦=2, 𝑧=3")).toBe(false);
    expect(needsPageImage("Let A = {1, 2}, B = {2, 3}, C = {3, 4}. Then A ⊆ B ∪ C and x₁ + x₂ = 2ⁿ.")).toBe(false);
  });

  it("still flags genuinely broken PDF text layers", () => {
    // Private Use Area glyphs from Symbol / MT Extra fonts
    expect(needsPageImage("Similarly, \uF024x\uF0CEU such that (P(x) and Q(x))")).toBe(true);
    // Foreign-script noise from maths font
    expect(needsPageImage("b) ư= + 2U₴ + 3г= = 10")).toBe(true);
    // Corrupted exponent glyph
    expect(needsPageImage("The following is a proof for: ∀𝑥∈ℝ (𝑥#≥0).")).toBe(true);
    // 2D operators whose bounds flatten badly
    expect(needsPageImage("Compute ∑ i = 1 to n of i^2.")).toBe(true);
    // Stacked vertical binomial/fraction lines
    expect(needsPageImage("Theorem\n𝑛\n𝑛1\n𝑛−𝑛1\n𝑛2\nDone")).toBe(true);
    // Large mid-line blank gap where an inline formula image was omitted
    expect(needsPageImage("Header\nA more compact notation identifies, say,               with the notation\nFooter")).toBe(true);
  });
});

describe("lean single-turn Claude pipeline mode", () => {
  it("disables built-in tools and coding-agent prompt for direct-JSON Claude calls", () => {
    const cmd = agentCommand(
      "claude",
      { lean: true, noTools: true, systemPrompt: PIPELINE_SYSTEM_PROMPT },
      ["page-1.jpg"],
      { model: "claude-opus-5-5", effort: "low", allowEdits: false },
    );
    expect(cmd.args).toContain("--setting-sources");
    expect(cmd.args[cmd.args.indexOf("--setting-sources") + 1]).toBe("");
    expect(cmd.args).toContain("--no-session-persistence");
    expect(cmd.args).toContain("--system-prompt");
    expect(cmd.args[cmd.args.indexOf("--system-prompt") + 1]).toBe(PIPELINE_SYSTEM_PROMPT);
    expect(cmd.args[cmd.args.indexOf("--tools") + 1]).toBe("");
    expect(cmd.args).not.toContain("--allowedTools");
    expect(cmd.args).not.toContain("--disallowedTools");
    expect(cmd.args).not.toContain("--permission-mode");
    expect(cmd.inlineImages).toEqual(["page-1.jpg"]);
    expect(cmd.streamInput).toBe(true);
  });

  it("keeps MCP tools when a harness is attached while still using the lean prompt", () => {
    const cmd = agentCommand(
      "claude",
      { lean: true, noTools: true, systemPrompt: PIPELINE_SYSTEM_PROMPT },
      false,
      { model: "claude-opus-5-5", effort: "medium", allowEdits: true },
      { url: "http://127.0.0.1:9999", token: "tok" },
    );
    expect(cmd.args).toContain("--no-session-persistence");
    expect(cmd.args).toContain("--system-prompt");
    expect(cmd.args).toContain("--mcp-config");
    expect(cmd.args[cmd.args.indexOf("--tools") + 1]).not.toBe("");
  });

  it("caps reasoning effort to low only on mechanical phases", () => {
    expect(phaseEffortOptions({ model: "claude-opus-5-5", effort: "medium" }, "maths").effort).toBe("low");
    expect(phaseEffortOptions({ model: "claude-opus-5-5", effort: "high" }, "breakdown").effort).toBe("low");
    expect(phaseEffortOptions({ model: "claude-opus-5-5", effort: "max" }, "summary").effort).toBe("low");
    expect(phaseEffortOptions({ model: "claude-opus-5-5", effort: "medium" }, "write").effort).toBe("medium");
    expect(phaseEffortOptions({ model: "claude-opus-5-5", effort: "high" }, "check").effort).toBe("high");
    expect(phaseEffortOptions({ model: "claude-opus-5-5" }, "maths").effort).toBeUndefined();
    expect(phaseEffortOptions({ model: "claude-opus-5-5", effort: "medium" }, "maths", ["medium", "high"]).effort).toBe("medium");
  });

  it("accepts intentional omissions but retries misformatted inline replies", () => {
    const pages = ["page-1.jpg", "page-2.jpg"];
    expect(canDirectJson("codex", false, { "samples.json": "[]" }, [], "assign")).toBe(true);
    expect(phaseEffortOptions({ effort: "high" }, "assign").effort).toBe("low");
    expect(validExtraction({ matches: [] }, "assign")).toBe(true);
    expect(validExtraction({ units: [] }, "assign")).toBe(false);
    expect(validExtraction({}, "maths", pages)).toBe(true);
    expect(validExtraction({ "page-1.jpg": "A", problems: ["blur"] }, "maths", pages)).toBe(true);
    expect(validExtraction({ pages: {} }, "maths", pages)).toBe(false);
    expect(validExtraction({ "page-3.jpg": "wrong page" }, "maths", pages)).toBe(false);
    expect(canDirectJson("codex", false, { "inventory.json": "{}" }, [], "plan")).toBe(true);
    expect(canDirectJson("codex", false, { "coverage.json": "{}" }, [], "coverage")).toBe(true);
    expect(validExtraction({ files: [] }, "plan")).toBe(true);
    // A revision may only take something out, or say why it can't be done.
    for (const reply of [{ R1: { remove: [2] } }, { "C2.1": { preview: { text: "First." } } }, { note: "Not in the slides." }]) expect(validExtraction(reply, "write")).toBe(true);
    for (const reply of [{}, { R1: {} }, { R1: null }, { page: { body: [] } }]) expect(validExtraction(reply, "write")).toBe(false);
    expect(validExtraction({ weeks: [] }, "plan")).toBe(true);
    expect(validExtraction({ gaps: [] }, "coverage")).toBe(true);
    expect(validExtraction({ gaps: [] }, "plan")).toBe(false);
    expect(validExtraction({ units: [] }, "breakdown")).toBe(true);
    expect(validExtraction({}, "breakdown")).toBe(false);
    expect(validExtraction(null, "breakdown")).toBe(false);
  });

  it("decides eligibility, inlines text files, and parses JSON replies robustly", () => {
    expect(canDirectJson("claude", false, { "source.txt": "hello", "page-1.jpg": new Uint8Array([1]) }, ["page-1.jpg"])).toBe(true);
    expect(canDirectJson("claude", true, { "source.txt": "hello" })).toBe(false);
    expect(canDirectJson("codex", false, { "source.txt": "hello" })).toBe(false);
    expect(canDirectJson("claude", false, { "big.txt": "x".repeat(INLINE_TEXT_MAX + 1) })).toBe(false);

    const prompt = buildDirectJsonPrompt(
      "Read `/tmp/job/source.txt`.\nWrite `out/units.json`: `{ \"units\": [] }`.",
      "/tmp/job",
      { "source.txt": "Theorem 1", "page-1.jpg": new Uint8Array([1]) },
      "units.json",
    );
    expect(prompt).toContain("Read `source.txt`.");
    expect(prompt).toContain("Return the following JSON directly");
    expect(prompt).toContain("### File: source.txt\nTheorem 1");
    expect(prompt).not.toContain("page-1.jpg\n");

    expect(parseJsonOutput('{"ok":true}')).toEqual({ ok: true });
    expect(parseJsonOutput("```json\n{\"ok\":true}\n```")).toEqual({ ok: true });
    expect(parseJsonOutput("Here is the result:\n{\"ok\":true}\nDone.")).toEqual({ ok: true });
  });
});

describe("an answer full of maths", () => {
  const read = (raw: string) => parseJsonOutput(raw);

  it("reads LaTeX typed with one backslash, leaving real escapes alone", () => {
    expect(read(String.raw`{"text":"Let \(\mathbf v\) be \"any\" vector.\n\nThen \(\frac{1}{2}\)"}`)).toEqual({ text: "Let \\(\\mathbf v\\) be \"any\" vector.\n\nThen \\(\\frac{1}{2}\\)" });
    expect(read(String.raw`{"text":"\(\theta \times \nabla\)\nNext","more":"\\(\\beta\\)"}`)).toEqual({ text: "\\(\\theta \\times \\nabla\\)\nNext", more: "\\(\\beta\\)" });
  });

  it("keeps a matrix's rows apart, however its backslashes were written", () => {
    const matrix = "\\[\\begin{bmatrix}1\\\\ 2\\\\-3\\end{bmatrix}\\]";
    expect(read(`{"text":"${matrix}"}`)).toEqual({ text: matrix });
    expect(read(`{"text":${JSON.stringify(matrix)},"other":"\\(x\\)"}`)).toEqual({ text: matrix, other: "\\(x\\)" });
  });

  it("accepts line breaks typed into a string, and still refuses an answer that was cut off", () => {
    expect(read('{"text":"one\ntwo\tthree"}')).toEqual({ text: "one\ntwo\tthree" });
    expect(() => read('{"C1":{"body":[{"t":"say","text":"and then')).toThrow();
  });
});

describe("packClaims deduplication", () => {
  it("stores each cited source once and references it by short id across claims", () => {
    const shared = { source: "Lecture 1, p. 4", text: "A proposition is a declarative sentence that is either true or false." };
    const other = { source: "Lecture 1, p. 5", text: "The negation of p is denoted ~p." };
    const packed = packClaims([
      { key: "C1/body/0", text: "Claim 1", cites: [shared] },
      { key: "C1/body/1", text: "Claim 2", cites: [shared, other] },
      { key: "C1/preview", text: "Preview", cites: [shared] },
    ]);
    expect(Object.keys(packed.sources)).toEqual(["s1", "s2"]);
    expect(packed.sources.s1).toEqual(shared);
    expect(packed.claims).toEqual([
      { key: "C1/body/0", text: "Claim 1", cites: ["s1"] },
      { key: "C1/body/1", text: "Claim 2", cites: ["s1", "s2"] },
      { key: "C1/preview", text: "Preview", cites: ["s1"] },
    ]);
    expect(verifyPrompt("claims.json")).toContain("`sources`");
  });
});

describe("resolveMechanicalChoices", () => {
  const accounts = [
    {
      id: "claude",
      agent: "claude" as const,
      label: "Claude",
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"] },
        { id: "claude-sonnet-4-6", label: "Sonnet 4.6", efforts: ["low", "medium", "high"] },
        { id: "claude-haiku-4-5", label: "Haiku 4.5", efforts: ["low", "medium"] },
      ],
    },
    {
      id: "claude_work",
      agent: "claude" as const,
      label: "Claude Work",
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"] },
        { id: "claude-sonnet-4-6", label: "Sonnet 4.6", efforts: ["low", "medium", "high"] },
      ],
    },
  ];
  const choices = [
    { agent: "claude" as const, options: { model: "claude-opus-5-5", effort: "medium" } },
    { agent: "claude" as const, options: { model: "claude-opus-5-5", account: "claude_work", effort: "medium" } },
  ];

  it("auto-routes Opus Claude accounts to Sonnet at low effort across all configured accounts", () => {
    expect(resolveMechanicalChoices("auto", choices, accounts)).toMatchObject([
      { agent: "claude", options: { model: "claude-sonnet-4-6", effort: "low" } },
      { agent: "claude", options: { model: "claude-sonnet-4-6", account: "claude_work", effort: "low" } },
    ]);
  });

  it("supports an explicit user-selected mechanical model and respects disabled models", () => {
    expect(resolveMechanicalChoices("claude:claude:claude-haiku-4-5", choices, accounts)).toMatchObject([
      { agent: "claude", options: { model: "claude-haiku-4-5", effort: "low" } },
    ]);
    expect(resolveMechanicalChoices("claude:claude:claude-haiku-4-5", choices, accounts, { claude: ["claude-haiku-4-5"] })).toEqual([]);
  });

  it("disables routing when set to primary", () => {
    expect(resolveMechanicalChoices("primary", choices, accounts)).toEqual([]);
  });
});

describe("single-turn Codex reading", () => {
  it("inlines text or image extraction only, reserving tools for larger and non-mechanical work", () => {
    const files = { "source.txt": "test" };
    const img = { "page-3.jpg": new Uint8Array([42]) };
    expect(canDirectJson("codex", false, files, undefined, "breakdown")).toBe(true);
    expect(canDirectJson("codex", false, img, ["page-3.jpg"], "maths")).toBe(true);
    expect(canDirectJson("codex", false, img, [], "maths")).toBe(false);
    expect(canDirectJson("codex", false, files, undefined, "write")).toBe(false);
    expect(canDirectJson("codex", true, files, undefined, "breakdown")).toBe(false);
    expect(canDirectJson("codex", false, { large: "a".repeat(INLINE_TEXT_MAX + 1) }, [], "breakdown")).toBe(false);
    const cmd = agentCommand("codex", { noTools: true }, ["page-3.jpg"], { allowEdits: true });
    expect(cmd.args).toEqual(expect.arrayContaining(["--ephemeral", "read-only", "--image", "page-3.jpg", "shell_tool", "unified_exec"]));
    expect(cmd.args).not.toContain("workspace-write");
    expect(cmd.args).not.toContain('model_reasoning_summary="detailed"');
  });
});

it("checks cited claims inline with Neon or Codex and leaves other reviews alone", () => {
  for (const agent of ["antigravity", "codex"] as const) {
    expect(canDirectJson(agent, false, { "claims.json": "{}" }, [], "check")).toBe(true);
    expect(canDirectJson(agent, true, { "claims.json": "{}" }, [], "check")).toBe(false);
    expect(canDirectJson(agent, false, { "review.json": "{}" }, [], "check")).toBe(false);
  }
  expect(validExtraction({ reject: [] }, "check")).toBe(true);
  expect(validExtraction({ passed: true }, "check")).toBe(false);
});

it("uses direct JSON for the concept writer and weekly summary without inlining unrelated tasks",()=>{
  expect(canDirectJson("codex",false,{"concepts.json":"[]"},[],"write")).toBe(true);
  expect(canDirectJson("codex",false,{"week.json":"{}"},[],"summary")).toBe(true);
  expect(canDirectJson("codex",true,{"concepts.json":"[]"},[],"write")).toBe(false);
  expect(validExtraction({requests:[]},"write")).toBe(true);
  expect(validExtraction({"C1.2":{body:[]}},"write")).toBe(true);
  expect(validExtraction({summary:{}},"summary")).toBe(true);
  expect(validExtraction({wrong:[]},"write")).toBe(false);
});
