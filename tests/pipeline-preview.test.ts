// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { describeOutput } from "../bridge/steps";
import { firstCitation, readingPreview } from "../src/lib/pipeline-preview";
import { runModelName } from "../src/lib/mac-processing";
import { countsInWords, pipelineProgress } from "../src/lib/pipeline-progress";
import type { RunStep } from "../src/lib/run-steps";

const step = (fields: Partial<RunStep> = {}): RunStep => ({
  id: "a1", title: "Read the maths: Logic.pdf, pages 17, 34", phase: "maths", agent: "claude",
  account: "claude", model: "sonnet", status: "running", createdAt: 1, ...fields,
});
const activity = (active: RunStep[] = [], file = "Logic.pdf") =>
  pipelineProgress("(6/149) " + file + ": reading the maths on pages 1, 2", undefined, undefined, active);

it("names a run's model as the picker does, with the login only where there are several", () => {
  const model = (id: string, name: string, account: string) => ({ id, name, account });
  const one = [model("claude:claude:sonnet", "Sonnet", "Claude"), model("codex:codex:gpt-6.3", "GPT-6.3", "Codex")];
  expect(runModelName(one, activity([step()]).model)).toBe("Sonnet");
  const two = [...one, model("claude:claude_work:sonnet", "Sonnet", "Claude · work")];
  expect(runModelName(two, "sonnet · claude_work")).toBe("Sonnet · work");
  expect(runModelName(two, "gpt-6.3 · codex")).toBe("GPT-6.3");
  // A model or login that has since gone keeps what the run said.
  expect(runModelName(two, "opus · claude")).toBe("opus · claude");
  expect(runModelName(two, undefined)).toBeUndefined();
});

describe("following the source being read", () => {
  it("uses the active call's images, even with another batch in progress or a truncated title", () => {
    const file = "A very long lecture about the foundations of mathematical logic and inference.pdf";
    const title = ("Read the maths: " + file + ", page 8").slice(0, 80);
    const current = step({ title, inputs: [{ name: "page-8.jpg", chars: 3 }] });
    const previous = step({ title, inputs: [{ name: "page-1.jpg", chars: 5 }], id: "a0" });
    expect(readingPreview(activity([current, previous], file), [previous, current])).toMatchObject({ page: 8, pages: [8], file });
  });

  it("moves both panes as the second page streams and decodes only actual model text", () => {
    const call = step({ progress: '{"page-17.jpg":"First\\nline","page-34.jpg":"The \\"next\\" page' });
    const preview = readingPreview(activity([call]), [call]);
    expect(preview).toMatchObject({ page: 34, streaming: true, excerpts: [
      { page: 34, text: 'The "next" page' }, { page: 17, text: "First\nline" },
    ] });
    expect(readingPreview(activity([step()]), [step({ thinking: call.progress })])?.excerpts).toEqual([]);
  });

  it("keeps only a matching transcription during a comparison", () => {
    const done = step({ status: "done", output: describeOutput({ "page-17.jpg": "Prior", "page-34.jpg": "Text" }) });
    const verify = step({ id: "a2", title: "Read the maths again, to compare: Logic.pdf, page 34" });
    expect(readingPreview(activity([verify]), [done, verify])).toMatchObject({
      title: "Checking transcription", streaming: false, page: 34, excerpts: [{ page: 34, text: "Text" }],
    });
    expect(readingPreview(activity([], "Other Logic.pdf"), [done])?.excerpts).toEqual([]);
    expect(readingPreview(activity([], "Logic.pdf"), [step({ title: "Read the maths: Other Logic.pdf, page 8" })])?.pages).toEqual([1, 2]);
  });

  it("never displays source block addresses as transcriptions, or source content in the writing stage", () => {
    const done = step({ title: "Pick passages from Logic.pdf (part 1 of 3)", status: "done", phase: "breakdown",
      output: describeOutput({ units: [{ title: "Proof", quote: [12, 14] }, { title: "Lemma", quote: "A statement" }] }) });
    expect(readingPreview(activity(), [done])?.excerpts).toEqual([{ title: "Proof", text: "" }, { title: "Lemma", text: "A statement" }]);
    expect(readingPreview(pipelineProgress("(2/4) Week 2", undefined, undefined, []), [done])).toBeUndefined();
    expect(readingPreview(undefined, [])).toBeUndefined();
  });

  it("says the bridge's counts in words, and still reads them as sent", () => {
    const sent = "Reading\n(7/149) Deadlines.md\n(2/5) Week 3";
    expect(countsInWords(sent)).toBe("Reading\nFile 7 of 149 · Deadlines.md\nWeek 3 · 2 of 5");
    expect(countsInWords("(1/2)\nSee (1/2) in the notes")).toBe("File 1 of 2\nSee (1/2) in the notes");
    expect(pipelineProgress("(7/149) Deadlines.md", undefined, undefined, [])).toMatchObject({ done: 6, total: 149 });
  });

  it("reads an actual citation and ignores invalid locations", () => {
    expect(firstCitation("<span data-source-page='17' data-source='pdf'>Read</span>")).toEqual({id: "pdf", page: 17});
    expect(firstCitation('<span data-source="vid" data-t="0"></span>')).toEqual({id: "vid", seconds: 0});
    expect(firstCitation('<p data-source="pdf" data-source-page="-3" data-t="oops"></p>')).toEqual({id: "pdf"});
    expect(firstCitation("<div>data-source</div>")).toBeUndefined();
  });
});
