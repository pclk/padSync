import { describe, expect, it } from "vitest";
import { DEFAULT_PROCESSING, PRESETS, processingFor, suggestedProcessingModel } from "@/lib/course-processing";
import { describeEstimate, estimateRun } from "@/lib/pipeline-estimate";
import type { CourseConcept, SourceEntity } from "@/lib/types";

// What a Process run will take, before it starts (src/lib/pipeline-estimate.ts).

const src = (path: string, size: number, cls = "lecture"): SourceEntity => ({
  id: path, kind: "source", notebookId: "c", parentId: "", hlc: "1", deleted: 0, dirty: 0,
  data: { name: path.split("/").pop()!, path, class: cls, origin: "folder", fingerprint: "f", size, modifiedAt: 0, state: "new", addedAt: 0, seenAt: 0 },
} as SourceEntity);
const concepts: CourseConcept[] = [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence", parent: "C5", week: 5 }, { id: "C6", label: "Functions", week: 6 }];

describe("estimateRun", () => {
  it("removes excluded books from reading, writing and maths before estimating", () => {
    const files = [src("Books/chapter.pdf", 300), src("course/Reading/notes.pdf", 50000000)];
    const settings = { ...PRESETS.high, excludeBookPdfs: true };
    expect(estimateRun(files, concepts, settings)).toEqual({ ...estimateRun([], concepts), excludedBooks: 2 });
  });
  it("limits the PDF transcription scenario per file, leaving text and standalone images in the forecast", () => {
    const pdf = src("notes.pdf", 100 * 35_000);
    const photo = src("photo.png", 1000);
    const files = [pdf, src("more.pdf", pdf.data.size), photo];
    const all = estimateRun(files, concepts);
    const limited = estimateRun(files, concepts, { ...PRESETS.moderate, maxMathsPages: 6, holdScans: true });
    expect(limited.mathsTokens.input).toBe(13 * 1600 * 1.6);
    expect(limited.calls[1]).toBeLessThan(all.calls[1]);
    expect(limited.inputTokens).toEqual(all.inputTokens);
    expect(estimateRun([pdf], concepts, { ...PRESETS.moderate, maxMathsPages: 0 }).mathsTokens.input).toBe(0);
  });
  it("ranges from no maths pages to every page read as maths, and writes the weeks after", () => {
    // Lecture 6 of CS1231S: 3.8 MB, 103 pages.
    const e = estimateRun([src("Week 6/Lecture06_Relations_full.pdf", 3_837_383)], concepts);
    expect(e.calls[0]).toBeLessThan(e.calls[1]);
    expect(e.calls[1]).toBeGreaterThan(30);
    expect(e.weeks).toBe(1);
    expect(describeEstimate(e)).toMatch(/^About \d+–\d+ AI calls, \d+–\d+ min$/);
  });

  it("counts a large standalone image once and overlaps independent files", () => {
    const photo = estimateRun([src("Appendix.JPG", 6_000_000)], concepts, PRESETS.saver);
    expect(photo.calls).toEqual([1, 3]);
    expect(photo.sourceTokens).toBe(500);
    const stack = Array.from({length: 8}, (_, i) => src(i + ".md", 60_000));
    const one = estimateRun([src("notes.md", 480_000)], concepts, PRESETS.saver);
    expect(estimateRun(stack, concepts, PRESETS.saver).minutes[0]).toBeLessThan(one.minutes[0]);
  });

  it("reads only part of a book, and a recording by the hour", () => {
    const book = estimateRun([src("Textbooks/Hammack.pdf", 300 * 35_000, "reading")], concepts);
    const notes = estimateRun([src("Week 5/notes.pdf", 300 * 35_000, "reading")], concepts);
    expect(book.calls[1]).toBeLessThan(notes.calls[1]);
    const video = estimateRun([src("Week 5/lecture.mp4", 600_000_000, "video")], concepts);
    expect(video.calls[0]).toBe(video.calls[1]);
    expect(describeEstimate(video)).toMatch(/^About \d+ AI calls, ~\d+ min$/);
  });
});

describe("course processing presets", () => {
  it("defaults to checked writing without publishing plain notebooks and handles an empty queue", () => {
    expect(processingFor(DEFAULT_PROCESSING)).toMatchObject({ commentary: true, plainFirst: false, fullBooks: false, smallParts: false });
    expect(estimateRun([], concepts)).toMatchObject({ calls: [0, 0], minutes: [0, 0], sourceTokens: 0, inputTokens: [0, 0], outputTokens: [0, 0] });
  });

  it("compares reading, writing, maths and whole book coverage for the same files", () => {
    const files = [src("Textbooks/Logic.pdf", 300 * 35000)];
    const saver = estimateRun(files, concepts, PRESETS.saver);
    const moderate = estimateRun(files, concepts, PRESETS.moderate);
    const high = estimateRun(files, concepts, PRESETS.high);
    expect(moderate.inputTokens[0]).toBeGreaterThan(saver.inputTokens[0]);
    expect(high.outputTokens[1]).toBeGreaterThan(moderate.outputTokens[1]);
    expect(high.mathsTokens.input).toBeGreaterThan(0);
    expect(estimateRun(files, concepts, { ...PRESETS.high, model: { agent: "antigravity", options: {} } }).mathsTokens.input).toBe(0);
    expect(saver.writingCalls).toBe(0);
    expect(saver.calls[0]).toBe(6); // Three outline calls plus three reading calls.
    expect(moderate.calls[0]).toBe(saver.calls[0] + moderate.writingCalls);
    expect(moderate.writingCalls).toBeGreaterThan(0);
    expect(high.calls[0]).toBe(20 + high.writingCalls);
    expect(high.sourceTokens).toBe(4 * saver.sourceTokens);
    expect(high.calls[1]).toBeGreaterThan(moderate.calls[1]);
    expect(estimateRun(files, concepts, processingFor({ selected: "high", overrides: { high: { commentary: false, fullBooks: false, smallParts: false } } }))).toEqual(saver);
  });
});

it("only forecasts thinking with enough matching history for each stage", () => {
  const model = { agent: "codex" as const, options: { model: "gpt-6.3-astra", effort: "high" } };
  const files = [src("notes.txt", 300)];
  const counts = { input: 1000, output: 400, reasoning: 300, calls: 3 };
  const run = { jobId: "j", kind: "process" as const, at: 1, model, tokenUsage: { ...counts, reported: 3, phases: { breakdown: counts } } };
  const saver = { ...PRESETS.saver, model };
  expect(estimateRun(files, concepts, saver, [run]).reasoningTokens).toBe(100);
  expect(estimateRun(files, concepts, { ...saver, commentary: true }, [run]).reasoningTokens).toBeUndefined();
  expect(estimateRun(files, concepts, saver, [{ ...run, model: { ...model, options: { ...model.options, effort: "low" } } }]).reasoningTokens).toBeUndefined();
  counts.calls = 2;
  run.tokenUsage.calls = run.tokenUsage.reported = 2;
  expect(estimateRun(files, concepts, saver, [run]).reasoningTokens).toBeUndefined();
});

it("recommends only enabled models with the requested effort, preferring the current login", () => {
  const id = "gpt-6.3-astra";
  const accounts = ["codex", "work"].map((label) => ({ id: label, label, agent: "codex" as const, models: [{ id, label: id, efforts: ["high"] }] }));
  expect(suggestedProcessingModel("high", accounts, {}, "work")?.options).toEqual({ account: "work", model: id, effort: "high" });
  accounts[0].models[0].efforts = ["low"];
  expect(suggestedProcessingModel("high", accounts, { work: [id] })).toBeUndefined();
  expect(suggestedProcessingModel("moderate", accounts, {})).toBeUndefined();
});

it("calibrates reading time only from complete runs with matching model, login and effort",()=>{
  const files=[src("notes.txt",600000)];
  const model={agent:"codex" as const,options:{model:"sol",effort:"low",account:"personal"}};
  const settings={...PRESETS.saver,commentary:false,model};
  const receipt={jobId:"abc",kind:"process" as const,at:1,model,tokenUsage:{input:10,output:3,calls:3,reported:3,
    phases:{breakdown:{calls:3,input:10,output:3}},phaseMs:{breakdown:30000}}};
  const baseline=estimateRun(files,concepts,settings).minutes[0];
  expect(estimateRun(files,concepts,settings,[receipt]).minutes[0]).toBeLessThan(baseline);
  expect(estimateRun(files,concepts,settings,[{...receipt,model:{...model,options:{...model.options,account:"work"}}}]).minutes[0]).toEqual(baseline);
});

it("allows a combined writer with local indexing and no transcription in study mode",()=>{
  const estimate=estimateRun([src("sheet.pdf",100000)],concepts,PRESETS.moderate,[],true);
  expect(estimate.writingCalls).toBe(1);
  expect(estimate.calls[0]).toBe(1);
  expect(estimate.mathsTokens).toEqual({input:0,output:0});
});
