// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWorkflow } from "../bridge/course-workflow";
import { macMaterials } from "@/lib/mac-materials";
import { db } from "@/lib/db";
import { courseWarnings } from "@/lib/course-warnings";
import { finishedPages } from "@/lib/pipeline-workspace";
import { cancelCourseJob, clearNotices, courseKeys, currentNotices, pipelineCompletionNotice, pollCourseJobs, queueReview, startPipeline, startScan, writeValue } from "@/lib/course-jobs";
import { processButtonLabel } from "@/components/sources/layout";
import { applyPage, type PipelineResult } from "@/lib/pipeline";
import { courseNotebooks, courseSources } from "@/lib/sources";
import { createFolder, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, SourceData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn(), syncOnce: vi.fn(async () => false) }));

// Course jobs (src/lib/course-jobs.ts): started from one screen, applied wherever you are, several
// courses at once, each result applied once.

type ServerJob = { status: string; output: string; error: string | null; createdAt: string; resultFiles?: { path: string; text: string }[] };
let server: Map<string, ServerJob>;
let posted: { agent: string; options: Record<string, unknown>; kind: string; notebookId: string; pipeline?: Record<string, unknown> }[];
let n = 0;

const proposal = (concepts: { id: string; label: string }[]): PipelineResult => ({
  version: 1, step: "concepts", course: "X", processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [],
  proposal: { concepts, weeks: [], added: concepts.map((c) => c.id) },
});
const finish = (id: string, result: PipelineResult) =>
  server.set(id, { ...server.get(id)!, status: "done", resultFiles: [{ path: "result.json", text: JSON.stringify(result) }] });

async function makeCourse(code: string) {
  const id = await createFolder(code);
  const row = (await db.entities.get(id)) as FolderEntity;
  await putEntities([{ ...row, data: { ...row.data, course: { code } } }]);
  return (await db.entities.get(id)) as FolderEntity;
}
const stored = (key: string) => JSON.parse(localStorage.getItem(key) ?? "null");
const inFlight = () => (stored("padsync.courseJobs") ?? []) as { id: string; courseId: string; count?: number }[];

beforeEach(async () => {
  await db.entities.clear();
  localStorage.clear();
  clearNotices();
  server = new Map();
  posted = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/jobs" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      const id = `job${++n}`;
      const pj = (body.files ?? []).find((f: { path: string }) => f.path === "pipeline.json");
      posted.push({ agent: body.agent, options: body.options, kind: body.kind, notebookId: body.notebookId, ...(pj ? { pipeline: JSON.parse(pj.text) } : {}) });
      server.set(id, { status: "queued", output: "", error: null, createdAt: new Date().toISOString() });
      return new Response(JSON.stringify({ job: { id } }), { status: 201 });
    }
    const m = url.match(/^\/api\/jobs\/([^/]+)(\/cancel)?$/);
    if (m?.[2]) {
      server.set(m[1], { ...server.get(m[1])!, status: "cancelled" });
      return new Response("{}");
    }
    const job = m && server.get(m[1]);
    return job ? new Response(JSON.stringify({ job })) : new Response("{}", { status: 404 });
  }));
});

describe("course jobs", () => {
  it("keeps Week 2 warnings off Week 1 when loading a completed run without snapshots", async () => {
    const pages = [1, 2].map(week => ({
      doc: `linalg/w0${week}/reference`, week, kind: "reference" as const, title: "Lesson", html: "", solutions: {},
    }));
    const warnings = ["Check this file", "Week 2 · C3.1 · source note · No definition here.", "Week 2: Lesson C3: 1 picture is named but not shown"];
    finish("saved", { ...proposal([]), step: "pages", pages, warnings });
    const result = await finishedPages("saved", []);
    expect(result?.pages.map(s => s.warnings)).toEqual([["Check this file"], warnings]);
  });

  it("saves native study settings and reference sheets without replacing other course data", async () => {
    const { courseTools } = await import("@/lib/mac-course-tools");
    const folder = await makeCourse("CS2100");
    const reload = async () => (await db.entities.get(folder.id)) as FolderEntity;
    await courseTools(folder, { op: "tool:format", count: 4, minutes: 45, note: "Definitions" });
    await courseTools(await reload(), { op: "tool:sheetText", note: "Logic" });
    expect(await courseTools(await reload(), { op: "tool:load" })).toMatchObject({
      format: { questionCount: 4, durationMinutes: 45 }, sheet: { items: [{ markdown: "Logic" }] }, pdfs: [],
    });
    await expect(courseTools(await reload(), { op: "tool:worksheet", picked: [] })).rejects.toThrow("Select");
  });

  it("drives the native workspace from draft to reviewed publication without a Sources route", async () => {
    const { nativeSources } = await import("@/lib/mac-sources");
    const { id: courseId } = await makeCourse("CS1231S");
    const jobId = "native-live";
    const page = { doc: "CS1231S/w5/overview", week: 5, kind: "overview", title: "Logic",
      html: '<section data-concept="C1"><p data-source="lecture">First</p><script>unsafe()</script></section>', solutions: {} };
    let state = "draft";
    const status = () => macMaterials({ courseId, action: "workspace", op: "status" });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/workspace")) return Response.json({ rows: [{ key: "page/" + page.doc, revision: 2,
        data: JSON.stringify({ page, state, warnings: ["Check this quote"] }) }] });
      if (url.includes("/steps")) return Response.json({ steps: [{ id: "a1", title: "Writing", output: "Output" }], at: 1 });
      return Response.json({ jobs: [{ id: jobId, kind: "pipeline", status: "running" }] });
    });
    const draft = await status();
    expect(draft).toMatchObject({ jobId, pages: [{ sources: ["lecture"], flagged: true }],
      steps: [{ output: "Output" }], selected: { state, sections: [{ id: "C1", markup: expect.stringContaining("First") }] } });
    expect(JSON.stringify(draft)).not.toContain("unsafe()");
    await expect(nativeSources({ courseId, op: "revision", jobId })).rejects.toThrow("verification");
    state = "ready";
    const id = await nativeSources({ courseId, op: "revision", jobId, section: "C1", note: "Edited" }) as string;
    expect(await status()).toMatchObject({ queue: [{ id }] });
    const plan = await nativeSources({ courseId, op: "reviewPlan", jobId: id }) as { signature: string };
    expect(plan).toMatchObject({ preview: [{ markup: expect.stringContaining("Edited") }] });
    await expect(nativeSources({ courseId, op: "apply", jobId: id, signature: "old" })).rejects.toThrow("Preview");
    expect(await courseNotebooks(courseId)).toHaveLength(0);
    await nativeSources({ courseId, op: "apply", jobId: id, signature: plan.signature });
    const [book] = await courseNotebooks(courseId);
    expect(await nativeSources({ courseId, op: "status", book: book.id })).toMatchObject({
      queue: [], selected: { state: "published", sections: [{ text: expect.stringContaining("Edited") }] },
    });
    await nativeSources({ courseId, op: "settings", time: "12:45", manual: true,
      policy: { adaptive: true, writers: 2, instructions: "Focus on logic", separateReview: true, maxCalls: 20 } });
    expect(await status()).toMatchObject({ time: "12:45", manual: true, policy: { adaptive: true, maxCalls: 20 } });
  });


  it("streams Mac activity while the workspace and its pictures are still pending", async () => {
    const { nativeSources } = await import("@/lib/mac-sources");
    const { id: courseId } = await makeCourse("CS1231S");
    const jobId = "activity-feed";
    const picture = "b".repeat(32);
    const page = { doc: "cs1231s/w01/overview", week: 1, kind: "overview", title: "Logic", solutions: {},
      html: `<section data-concept="C1"><p>Logic</p><img src="#picture-${picture}" alt="diagram"></section>` };
    let releaseWorkspace!: () => void, releasePictures!: () => void, loadingPictures!: () => void;
    const workspace = new Promise<void>(resolve => { releaseWorkspace = resolve; });
    const pictures = new Promise<void>(resolve => { releasePictures = resolve; });
    const started = new Promise<void>(resolve => { loadingPictures = resolve; });
    let historyReads = 0, workspaceReads = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.startsWith("/api/jobs?")) {
        historyReads++;
        return Response.json({ jobs: [{ id: jobId, kind: "pipeline", status: "running" }] });
      }
      if (url.includes("/workspace")) {
        workspaceReads++;
        await workspace;
        return Response.json({ rows: [{ key: "page/" + page.doc, revision: 1,
          data: JSON.stringify({ page, state: "draft", warnings: [] }) }] });
      }
      if (url.includes("/pictures")) {
        loadingPictures();
        await pictures;
        return Response.json({ pictures: { [picture]: { mime: "image/png", data: "QUJD" } } });
      }
      if (url.includes("/steps")) {
        const since = Number(url.split("since=")[1]);
        const steps = [{ id: "a1", status: "done", output: "Searchable output", createdAt: 1 },
          { id: "a1t1", status: "running", title: "Consultation", createdAt: 2 }];
        return Response.json({ steps: steps.slice(since, since + 1), at: Math.min(since + 1, 2) });
      }
      return Response.json({});
    });
    const feed = (stepsVersion?: string) => nativeSources({ courseId, op: "status", activityFeed: true, fullSteps: true, stepsVersion }) as Promise<{ stepsVersion: string }>;
    const first = await feed();
    expect(first).toMatchObject({ jobId, previewPending: true, steps: [{ id: "a1", output: "Searchable output" }] });
    expect(first).not.toHaveProperty("selected");
    const preview = nativeSources({ courseId, op: "activityPreview", jobId });
    const next = await feed(first.stepsVersion);
    expect(next).toMatchObject({ steps: ["a1", { id: "a1t1", consultedBy: "a1" }] });
    expect(workspaceReads).toBe(1);
    releaseWorkspace();
    await started;
    const unchanged = await feed(next.stepsVersion);
    expect(unchanged).toMatchObject({ sameSteps: true });
    expect(unchanged).not.toHaveProperty("steps");
    releasePictures();
    expect(await preview).toMatchObject({ jobId, selected: { doc: page.doc, sections: [{ id: "C1" }] } });
    expect(historyReads).toBe(3);
    expect(await nativeSources({ courseId, op: "activityPreview", jobId: "old-selection" })).toBeNull();
  });

  it("pairs each preview with its impact even if an earlier page has no publishable sections", async () => {
    const { nativeSources } = await import("@/lib/mac-sources");
    const { id: courseId } = await makeCourse("LinAlg");
    const jobId = "mixed-preview";
    const pages: PipelineResult["pages"] = [
      { doc: "LinAlg/w1/overview", title: "Empty", kind: "overview", week: 1, html: "", solutions: {} },
      { doc: "LinAlg/w1/reference", title: "Vectors", kind: "reference", week: 1,
        html: '<section data-concept="C1"><p>Dot product</p></section>', solutions: {} },
    ];
    await queueReview(courseId, { jobId, result: { ...proposal([]), proposal: undefined, step: "pages", pages } });
    expect(await nativeSources({ courseId, op: "reviewPlan", jobId })).toMatchObject({
      pages: [{ title: "Vectors", sections: [{ action: "add" }] }],
      preview: [{ title: "Vectors", markup: expect.stringContaining("Dot product") }],
    });
    expect(await courseNotebooks(courseId)).toHaveLength(0);
    expect(posted).toHaveLength(0);
  });

  it("keeps week proposal usage separate from course proposals, file processing and feedback", async () => {
    const { id: courseId } = await makeCourse("LinAlg");
    const slide = newEntity<"source", SourceData>("source", courseId, "", {
      name: "slides.pdf", path: "Week 3/slides.pdf", class: "readable", origin: "folder", fingerprint: "v1",
      size: 100, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1,
    }, "slides");
    await putEntities([slide]);
    const review = () => macMaterials({ courseId, action: "review", picked: [] });
    const jobId = await macMaterials({ courseId, action: "weekTopics", week: 3 }) as string;
    const usage = { input: 1100, output: 340, cached: 200, reasoning: 100, calls: 2, reported: 2, phases: {} };
    finish(jobId, { ...proposal([]), tokenUsage: usage });
    await pollCourseJobs();
    expect(await review()).toMatchObject({
      courseProposal: { eligible: 1, previous: undefined },
      weekProposals: [{ week: 3, eligible: 1, previous: { input: 1100, output: 340 } }],
      proposal: { id: jobId, usage: { input: 1100, output: 340 } },
    });
    await macMaterials({ courseId, action: "dismiss", jobId });
    const again = await startPipeline((await db.entities.get(courseId)) as FolderEntity, "concepts",
      { reorganise: { week: 3, sources: ["slides"] }, note: "Be brief", previous: [] });
    finish(again, { ...proposal([]), tokenUsage: { ...usage, input: 3000 } });
    await pollCourseJobs();
    expect(await review()).toMatchObject({ weekProposals: [{ previous: { input: 1100 } }], proposal: { usage: { input: 3000 } } });
    await putEntities([{ ...slide, data: { ...slide.data, fingerprint: "v2" } }]);
    expect(await review()).toMatchObject({ weekProposals: [{ week: 3, previous: undefined }] });
  });

  it("Process handles a new week in one job and saves its topics before publishing the selected pages", async () => {
    const folder = await makeCourse("LinAlg"), courseId = folder.id, keys = courseKeys(courseId);
    const existing = { id: "C1", label: "Vectors", week: 1 };
    const course = { code: "LinAlg", concepts: [existing] };
    const files = ["deck", "lab", "later"].map(id => newEntity<"source", SourceData>("source", courseId, "", {
      name: id + ".pdf", path: id + (id === "later" ? " Week 5.pdf" : " Week 4.pdf"), class: "readable", origin: "folder",
      fingerprint: id, size: 100, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1,
    }, id));
    await putEntities([{ ...folder, data: { ...folder.data, course } }, ...files]);
    const plan = { mode: "only", week: 1, lectures: false, files: {} };
    writeValue(keys.sourcePlan, plan);
    const outputs = { lesson: true, overview: false, practice: false };
    const selected = { deck: "deck", lab: "lab" };
    const jobId = await macMaterials({ courseId, action: "processFiles", files: selected, outputs }) as string;
    expect(posted).toHaveLength(1);
    expect(posted[0].pipeline).toMatchObject({ step: "process", newTopicWeeks: [4], only: ["deck", "lab"], outputs,
      sourceWeeks: { deck: 4, lab: 4 }, planning: { requireAll: true } });
    const added = [{ id: "C2", label: "Matrices", week: 4 }, { id: "C2.1", parent: "C2", label: "Inverses", week: 4 }];
    finish(jobId, { ...proposal([]), step: "process", proposal: undefined, newTopics: added, touched: ["C2.1"],
      processed: Object.keys(selected).map(id => ({ id, fingerprint: id, units: 1, dropped: 0, events: 0 })),
      pages: [{ doc: "linalg/w04/reference", title: "Week 4 Lesson", kind: "reference", week: 4, solutions: {},
        html: '<section data-concept="C2.1"><p>Matrix inverses</p></section>' }] });
    await pollCourseJobs();
    expect(inFlight()).toEqual([]);
    expect(stored(keys.proposal)).toBeNull();
    expect(stored(keys.sourcePlan)).toEqual(plan);
    expect(((await db.entities.get(courseId)) as FolderEntity).data.course?.concepts).toEqual([existing, ...added]);
    expect((await courseNotebooks(courseId)).map(n => n.data.doc)).toEqual(["linalg/w04/reference"]);
    expect((await courseSources(courseId)).map(s => s.data.state)).toEqual(["processed", "processed", "new"]);
  });

  it("does not publish a new week's pages over topics edited while Process was running", async () => {
    const folder = await makeCourse("LinAlg"), courseId = folder.id;
    const original = { id: "C1", label: "Vectors", week: 1 };
    const edited = { id: "C2", label: "Hand-picked", week: 4 };
    const save = (concepts: typeof original[]) => putEntities([{ ...folder, data: { ...folder.data, course: { code: "LinAlg", concepts } } }]);
    await save([original]);
    await putEntities([newEntity<"source", SourceData>("source", courseId, "", {
      name: "lab.pdf", path: "Week 4/lab.pdf", class: "readable", origin: "folder", fingerprint: "lab",
      size: 100, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1,
    }, "lab")]);
    const id = await macMaterials({ courseId, action: "process", preset: "moderate", pending: ["lab"] }) as string;
    expect(posted[0].pipeline?.newTopicWeeks).toEqual([4]);
    await save([original, edited]);
    finish(id, { ...proposal([]), step: "process", proposal: undefined, newTopics: [{ ...edited, label: "Automatic" }],
      pages: [{ doc: "linalg/w04/reference", title: "Week 4", kind: "reference", week: 4, solutions: {},
        html: '<section data-concept="C2"><p>Matrices</p></section>' }] });
    await pollCourseJobs();
    expect(stored(courseKeys(courseId).notes)).toContain("topics changed");
    expect(((await db.entities.get(courseId)) as FolderEntity).data.course?.concepts).toEqual([original, edited]);
    expect(await courseNotebooks(courseId)).toEqual([]);
  });

  it("Approve and rewrite uses the approved week and keeps the normal writer settings and budgets", async () => {
    const folder = await makeCourse("LinAlg"), courseId = folder.id, keys = courseKeys(courseId);
    const course = {code:"LinAlg", assessment:"Closed book", concepts:[{id:"C1",label:"Vectors",week:1}]};
    const slides = [1,3].map(week => newEntity<"source", SourceData>("source",courseId,"",{
      name:"slides.pdf",path:`Week ${week}/slides.pdf`,class:"readable",origin:"folder",fingerprint:"fp"+week,
      size:100,modifiedAt:1,state:"new",addedAt:1,seenAt:1,
    }, "slides"+week));
    await putEntities([{...folder,data:{...folder.data,course}}, ...slides]);
    writeValue(keys.sourcePlan,{mode:"only",week:1,lectures:false,files:{},teaching:"learning",quality:{holdWeak:true}});
    writeValue(keys.policy,{maxCalls:12,maxTokens:80000,instructions:"Keep numbered results."});
    const jobId = await macMaterials({courseId,action:"weekTopics",week:3}) as string;
    const topic = {id:"C2.1",label:"Inverses",week:3,parent:"C2"};
    const concepts = [...course.concepts,{id:"C2",label:"Matrices",week:3},topic];
    finish(jobId,{...proposal([]),proposal:{concepts,weeks:[],added:[topic.id],
      reorganised:{week:3,topics:[{...topic,from:[]}],replaced:{}}}});
    await pollCourseJobs();
    await macMaterials({courseId,action:"approve",jobId,rewrite:true});
    expect(posted.at(-1)?.pipeline).toMatchObject({
      step:"process",concepts,only:["slides3"],weekScope:[3],assessment:course.assessment,teaching:"learning",
      quality:{holdWeak:true},policy:{maxCalls:12,maxTokens:80000,instructions:"Keep numbered results."},
      planning:{requireAll:true},commentary:true,
    });
    expect(stored(keys.sourcePlan).week).toBe(1);
  });

  it("reviews a Mac proposal and updates only the files shown in the native sheet", async () => {
    const { id: courseId } = await makeCourse("CS3230");
    const request = { courseId, action: "process", preset: "saver" } as const;
    await putEntities([newEntity<"source", SourceData>("source", courseId, "", {
      name: "a.pdf", path: "a.pdf", class: "readable", origin: "folder", fingerprint: "a", size: 100,
      modifiedAt: 1, state: "changed", addedAt: 1, seenAt: 1,
    }, "lecture")]);
    const jobId = await startPipeline((await db.entities.get(courseId)) as FolderEntity, "concepts");
    finish(jobId, proposal([{ id: "C1", label: "Arrays" }, { id: "C2", label: "Trees" }]));
    await pollCourseJobs();
    expect(await macMaterials({ courseId, action: "review" })).toMatchObject({ proposal: { id: jobId }, pending: ["lecture"] });
    await expect(macMaterials({ courseId, action: "approve", jobId: "old" })).rejects.toThrow("proposal changed");
    await macMaterials({ courseId, action: "approve", jobId, keep: ["C1"] });
    await expect(macMaterials({ ...request, pending: [] })).rejects.toThrow("syncing");
    await macMaterials({ ...request, pending: ["lecture"] });
    expect(posted[1].pipeline).toMatchObject({ step: "process", concepts: [{ id: "C1" }], only: ["lecture"], commentary: false });
    await expect(macMaterials({ courseId, action: "scan" })).rejects.toThrow("already");
    await macMaterials({ courseId, action: "cancel", jobId: inFlight()[0].id });
    expect(inFlight()).toEqual([]);
  });

  it("adds local imports during a Mac run without replacing, moving or dropping its sources", async () => {
    const course = await makeCourse("MA1000");
    const courseId = course.id;
    const original = "a".repeat(64);
    const file = (path: string, sha256 = original) => ({ path, sha256, size: 50, mtime: 42 });
    await putEntities(["notes.pdf", "slides.pdf"].map(path => newEntity<"source", SourceData>("source", courseId, "", {
      name: path, path, class: "readable", origin: "folder", fingerprint: original, size: 50,
      modifiedAt: 42, state: "new", addedAt: 1, seenAt: 1,
    }, path)));
    const before = await courseSources(courseId);
    const jobId = await startPipeline(course, "process", { only: ["notes.pdf"] });
    const request = { courseId, action: "importSources", code: "MA1000", imports: [
      file("Week 2/Tutorial.pdf"), file("notes.pdf", "b".repeat(64)), file("Lecture.mp4"),
      file("Lecture.mp4.part"), file(".padsync/cache.json"), file("Week 2/Tutorial.pdf"),
    ] } as const;
    await expect(macMaterials({ ...request, code: "MA2000" })).rejects.toThrow("folder changed");
    expect(await macMaterials(request)).toBe(2);
    expect(await macMaterials(request)).toBe(0);
    const files = await courseSources(courseId);
    expect(files).toHaveLength(4);
    expect(files).toEqual(expect.arrayContaining(before));
    expect(files.find(s => s.data.path === "Week 2/Tutorial.pdf")?.data).toMatchObject({ state: "new", class: "problem" });
    expect(files.find(s => s.data.path === "Lecture.mp4")?.data).toMatchObject({ state: "new", class: "video" });
    expect(posted).toHaveLength(1);
    expect(inFlight().map(j => j.id)).toEqual([jobId]);
    await cancelCourseJob(jobId);
  });

  it("can set aside even short book PDFs without losing the course evidence or broadening a selection", async () => {
    const course = await makeCourse("MA1000");
    const paths = ["Week 1/References/part.PDF", "Textbooks/Ch1.pdf", "Notebooks/demo.pdf", "Readings/notes.md"];
    await putEntities(paths.map(path => newEntity<"source", SourceData>("source", course.id, "", {
      path, name: path, class: "readable", origin: "folder", fingerprint: path, size: 500,
      state: "new", modifiedAt: 1, addedAt: 1, seenAt: 1,
    }, path)));
    writeValue(courseKeys(course.id).processing, { selected: "moderate", overrides: { moderate: { excludeBookPdfs: true } } });
    await expect(startPipeline(course, "process", { only: paths.slice(0, 2) })).rejects.toThrow("No files left");
    expect(posted).toHaveLength(0);
    const id = await startPipeline(course, "process");
    expect(posted[0].pipeline).toMatchObject({ only: expect.arrayContaining(paths.slice(2)), reusePending: true });
    expect(posted[0].pipeline?.sources).toHaveLength(4);
    expect(inFlight()[0].count).toBe(2);
    await cancelCourseJob(id);
    const picked = await startPipeline(course, "process", { only: [paths[1], paths[2]], reusePending: true });
    expect(posted[1].pipeline?.only).toEqual([paths[2]]);
    await cancelCourseJob(picked);
  });

  it("catches up a missing Mac selection once during review and never substitutes pending files", async () => {
    const { syncOnce } = await import("@/lib/sync");
    const pull = vi.mocked(syncOnce).mockClear();
    const { id: courseId } = await makeCourse("LinAlg");
    const file = (id: string, state: "new" | "processed") => newEntity<"source", SourceData>("source", courseId, "", {
      name: id + ".pdf", path: id + ".pdf", class: "readable", origin: "folder", fingerprint: id, size: 500,
      state, modifiedAt: 1, addedAt: 1, seenAt: 1,
    }, id);
    await putEntities([file("pending", "new")]);
    pull.mockImplementationOnce(async () => {
      await putEntities([file("MATLAB", "processed")]);
      return false;
    });
    const review = { courseId, action: "review" as const, picked: ["MATLAB"], reprocess: { MATLAB: "MATLAB" } };
    expect(await macMaterials(review)).toMatchObject({
      pending: ["pending"], inspection: { count: 1, rows: [{ id: "MATLAB", reason: "" }, { id: "pending", reason: "Not selected" }] },
    });
    expect(pull).toHaveBeenCalledTimes(1);
    await macMaterials(review);
    expect(pull).toHaveBeenCalledTimes(1);
    await expect(macMaterials({ ...review, picked: ["gone"] })).rejects.toThrow("missing or still syncing");
    expect(pull).toHaveBeenCalledTimes(2);
    await expect(macMaterials({ ...review, action: "process", picked: ["gone"] })).rejects.toThrow("file list changed");
    expect(pull).toHaveBeenCalledTimes(2);
    expect(posted).toEqual([]);
  });

  it("queues Activities on the Mac with one published week and no file reads or source plan", async () => {
    const { id: courseId } = await makeCourse("LinAlg");
    const keys = courseKeys(courseId);
    writeValue(keys.workflow, { ...defaultWorkflow, mode: "assisted" });
    const run = () => macMaterials({ courseId, action: "activities", week: 1 });
    await expect(run()).rejects.toThrow("Publish a Lesson");
    expect(posted).toHaveLength(0);
    for (const week of [1, 2]) await applyPage(courseId, {
      doc: `linalg/w0${week}/reference`, week, kind: "reference", title: "MATLAB", solutions: {},
      html: `<section data-concept="C${week}"><p>Week ${week} vectors</p></section>`,
    });
    await run();
    expect(posted[0].pipeline).toMatchObject({
      step: "pages", weekScope: [1], weeksToRender: [1], sources: [],
      outputs: { lesson: false, overview: false, practice: true },
      activityLessons: [{ week: 1, sections: [{ concept: "C1", text: "Week 1 vectors" }] }],
    });
    expect(posted[0].pipeline?.planning).toBeUndefined();
    writeValue(keys.deferred, [2]);
    const note = "Week 1: No new activities recommended. Recall covers this topic.";
    finish(inFlight()[0].id, { version: 1, step: "pages", course: "LinAlg", pages: [], processed: [],
      failed: [], skipped: [], touched: [], deferredWeeks: [], warnings: [note] });
    await pollCourseJobs();
    expect(stored(keys.deferred)).toEqual([2]);
    expect(stored(keys.pipelineLast)).toBe(note);
    expect(courseWarnings([note])).toMatchObject({ issues: [], details: [note] });
    expect(currentNotices().some(n => n.message.includes("No new activities"))).toBe(true);
  });

  it("retries the unchanged lecture files directly without including a pending book or changing the schedule", async () => {
    const folder = await makeCourse("LinAlg");
    const courseId = folder.id;
    const keys = courseKeys(courseId);
    const course = { code: "LinAlg", concepts: [{ id: "C1", label: "MATLAB", week: 1 }] };
    const files = ["Week 1", "MATLAB", "Book"].map((id,i) => newEntity<"source",SourceData>("source",courseId,"",{
      name:id+".pdf", path:id+".pdf", class:"readable", origin:"folder", fingerprint:id, size:100,
      modifiedAt:1, addedAt:1, seenAt:1, state:i<2?"processed":"new",
    },id));
    await putEntities([{...folder,data:{...folder.data,course}},...files]);
    const plan = {mode:"only",week:1,lectures:false,files:{Book:{fingerprint:"Book",role:"hold"}}};
    writeValue(keys.sourcePlan,plan);
    writeValue(keys.readingReport,{proposal:{files:files.map(({id,data})=>({id,path:data.path,fingerprint:id,use:"read"}))}});
    writeValue(keys.pipelineLast,files.slice(0,2).map(({data})=>data.name+" · Assign the file or its page ranges to a week. Uncertain pages: 2.").join("\n"));
    const review = await macMaterials({courseId, action:"review"}) as {retry:{id:string;fingerprint:string}[];last:string};
    expect(review.last).not.toContain("Assign the file");
    expect(review.retry.map(f=>f.id)).toEqual(["Week 1","MATLAB"]);
    const run = (files:Record<string,string>) => macMaterials({courseId,action:"processFiles",files});
    await expect(run({MATLAB:"replacement"})).rejects.toThrow("changed");
    await expect(run({Book:"Book"})).rejects.toThrow("On hold");
    await expect(run({})).rejects.toThrow();
    expect(posted).toHaveLength(0);
    await run(Object.fromEntries(review.retry.map(f=>[f.id,f.fingerprint])));
    expect(posted[0].pipeline).toMatchObject({step:"process",planning:{requireAll:true},sourceWeeks:{"Week 1":1,MATLAB:0}});
    expect(posted[0].pipeline?.weekScope).toBeUndefined();
    expect([...(posted[0].pipeline!.only as string[])].sort()).toEqual(["MATLAB","Week 1"]);
    expect(stored(keys.sourcePlan)).toEqual(plan);
    await cancelCourseJob(inFlight()[0].id);
  });

  it("reprocesses the exact Mac selection even when it has the same size as the pending set", async () => {
    const folder = await makeCourse("LinAlg");
    const courseId = folder.id;
    const course = { code: "LinAlg", concepts: [{ id: "C1", label: "MATLAB", week: 1 }] };
    const files = ["done", "pending", "missing"].map((id, i) => newEntity<"source", SourceData>("source", courseId, "", {
      name: id + ".pdf", path: id + ".pdf", class: "readable", origin: "folder", fingerprint: id, size: 100,
      modifiedAt: 1, state: i === 0 ? "processed" : i === 1 ? "new" : "deleted", addedAt: 1, seenAt: 1,
      ...(i === 0 ? { processed: { fingerprint: id, at: 1, units: 0 } } : {}),
    }, id));
    await putEntities([{ ...folder, data: { ...folder.data, course } }, ...files]);
    const pick = { courseId, action: "process" as const, preset: "moderate" as const, pending: ["pending"], picked: ["done"], reprocess: { done: "done" } };
    await expect(macMaterials({ ...pick, picked: ["missing"] })).rejects.toThrow("file list changed");
    await expect(macMaterials({ ...pick, reprocess: { done: "older" } })).rejects.toThrow("syncing");
    expect(await macMaterials({ courseId, action: "review", picked: pick.picked })).toMatchObject({
      pending: ["pending"], inspection: { count: 1, rows: [{ id: "done", reason: "" }, { id: "pending", reason: "Not selected" }] },
    });
    await macMaterials(pick);
    expect(posted.at(-1)?.pipeline).toMatchObject({ only: ["done"], reusePending: true,
      sources: [{ id: "done", state: "processed", processed: "done" }, { id: "pending", state: "new" }] });
    await cancelCourseJob(inFlight()[0].id);
    await putEntities([{ ...files[1], data: { ...files[1].data, state: "processed" } }]);
    await macMaterials({ ...pick, pending: [], picked: ["done", "pending"], reprocess: { done: "done", pending: "pending" } });
    expect(posted.at(-1)?.pipeline).toMatchObject({ only: ["done", "pending"] });
    await cancelCourseJob(inFlight()[0].id);
  });

  it("reviews an Astra plan, rejects stale approvals and skips unchanged reserves on the next scheduled scan", async () => {
    const folder = await makeCourse("CS1101");
    const courseId = folder.id, keys = courseKeys(courseId);
    const course = { code: "CS1101", concepts: [{id: "C1", week: 1, label: "Trees"}] };
    await putEntities([{...folder, data: {...folder.data, course}}]);
    const files = ["Week 1/lecture.pdf", "Week 1/notes.pdf"].map((path,i) => ({
      path, sha256: String(i+1).repeat(64), class:"readable", size:2000, mtime:1,
    }));
    const scan = async () => {
      const id = await startScan(courseId, course.code, true);
      server.set(id, {...server.get(id)!, status:"done", output:JSON.stringify({
        version:1,course:course.code,folder:"test",found:true,files,skipped:[],scannedAt:Date.now(),complete:true,
      })});
      await pollCourseJobs();
    };
    const workflow = {...defaultWorkflow, mode:"assisted" as const};
    await macMaterials({courseId, action:"workflow", workflow});
    writeValue(keys.schedule, "09:00");
    await scan();
    const jobId = inFlight()[0].id;
    expect(posted.at(-1)).toMatchObject({agent:"codex", options:{model:"gpt-6.3-astra",effort:"high"},
      pipeline:{version:3,step:"plan",roles:{},planning:{rounds:1}}});
    const docs = await courseSources(courseId);
    const sourcePlan = {strategy:"Require examples",criteria:["Working"],files:docs.map(s => ({
      id:s.id, path:s.data.path, fingerprint:s.data.fingerprint, week:1, use:"read" as const, reason:"Core",
    }))};
    finish(jobId,{...proposal([]), step:"plan",proposal:undefined,sourcePlan});
    await pollCourseJobs();
    expect(inFlight()).toEqual([]);
    expect(stored(keys.readingPlan).estimate).toMatch(/AI calls/);
    const request = {courseId, action:"approveReading" as const, jobId, changes:{[docs[1].id]:"reserve" as const}};
    await macMaterials({courseId,action:"workflow",workflow:{...workflow,rounds:2}});
    await expect(macMaterials(request)).rejects.toThrow("settings changed");
    await macMaterials({courseId,action:"workflow",workflow});
    await macMaterials(request);
    const approved = {...sourcePlan,files:[sourcePlan.files[0],{...sourcePlan.files[1],use:"reserve" as const,reason:"Your selection"}]};
    expect(posted.at(-1)?.pipeline).toMatchObject({step:"process",planning:{approved}});
    expect(stored(keys.readingPlan)).toBeNull();
    finish(inFlight()[0].id,{...proposal([]),step:"process",proposal:undefined,sourcePlan:approved,
      processed:[{id:docs[0].id,fingerprint:docs[0].data.fingerprint,units:2,dropped:0,events:0}],
      coverage:{gaps:[],rounds:0,added:[],reason:"Sufficient"}});
    await pollCourseJobs();
    expect(stored(keys.workflow).strategy).toBe("Require examples");
    expect(stored(keys.readingReport).coverage.reason).toBe("Sufficient");
    await scan();
    expect(inFlight()).toEqual([]);
    files.push({...files[0],path:"Week 1/late.pdf",sha256:"c".repeat(64)});
    await scan();
    expect(posted.at(-1)?.pipeline).toMatchObject({step:"plan",planning:{strategy:"Require examples"}});
    await cancelCourseJob(inFlight()[0].id);
    await macMaterials({courseId,action:"workflow",workflow:{...workflow,mode:"auto"}});
    await scan();
    expect(posted.at(-1)?.pipeline).toMatchObject({step:"process",planning:{rounds:1}});
  });

  it("matches unassigned files before scheduled reading and reuses decisions until a file changes", async () => {
    const folder = await makeCourse("CS1111");
    const courseId = folder.id;
    const course = { code: "CS1111", concepts: [{ id: "C1", label: "Logic", week: 1 }, { id: "C2", label: "Graphs", week: 2 }] };
    await putEntities([{ ...folder, data: { ...folder.data, course } }]);
    const files = ["notes.pdf", "mixed.pdf", "Week 2/Lecture.pdf", "syllabus.pdf"].map((path, i) => ({
      path, sha256: String(i + 1).repeat(64), class: i === 3 ? "admin" : "readable", size: 12000, mtime: 1,
    }));
    const scan = async (scheduled = false, complete = true) => {
      const id = await startScan(courseId, course.code, scheduled);
      server.set(id, { ...server.get(id)!, status: "done", output: JSON.stringify({
        version: 1, course: course.code, folder: "test", found: true, files, skipped: [], scannedAt: Date.now(), complete,
      }) });
      await pollCourseJobs();
    };
    await scan();
    expect(inFlight()).toHaveLength(0);
    const review = await macMaterials({ courseId, action: "sourcePlan", edit: { mode: "only", week: 1, autoAssign: true } });
    expect(review).toMatchObject({ inspection: { count: 0, candidates: 2, autoAssign: true } });
    await scan(false, false);
    expect(inFlight()).toHaveLength(0);
    const keys = courseKeys(courseId);
    writeValue(keys.schedule, "08:00");
    await scan(true);
    const request = posted.at(-1)!.pipeline!;
    expect(request).toMatchObject({ version: 3, step: "assign", segment:true });
    expect(request.weekScope).toBeUndefined();
    const sent = request.sources as { id: string; path: string; fingerprint: string }[];
    expect(sent.map(s => s.path).sort()).toEqual(["mixed.pdf", "notes.pdf", "syllabus.pdf"]);
    const notes = sent.find(s => s.path === "notes.pdf")!;
    const mixed = sent.find(s => s.path === "mixed.pdf")!;
    expect((request.only as string[]).sort()).toEqual([notes.id, mixed.id].sort());
    finish(inFlight()[0].id, { ...proposal([]), step: "assign", proposal: undefined, course: course.code,
      assignments: [{ ...notes, topic: "C1", page: 3, week: 1 }, { ...mixed, week: 0, reason: "Mixed material" }] });
    await pollCourseJobs();
    expect(posted.at(-1)?.pipeline).toMatchObject({ step: "process", only: [notes.id], sourceWeeks: { [notes.id]: 1 }, weekScope: [1] });
    expect((await courseSources(courseId)).every(s => s.data.state === "new")).toBe(true);
    await cancelCourseJob(inFlight()[0].id);
    await scan();
    expect(inFlight()).toHaveLength(0);
    expect(await macMaterials({ courseId, action: "review" })).toMatchObject({ inspection: { count: 1, candidates: 1 } });
    files[0].sha256 = "a".repeat(64);
    files[0].mtime++;
    await scan();
    expect(posted.at(-1)?.pipeline).toMatchObject({ step: "assign", only: [notes.id], sources: [{ id: notes.id, fingerprint: files[0].sha256 }, {class: "admin"}] });
    finish(inFlight()[0].id, { ...proposal([]), step: "assign", assignments: [{ ...notes, topic: "C1", week: 1 }] });
    await pollCourseJobs();
    expect(await macMaterials({ courseId, action: "review" })).toMatchObject({ inspection: { count: 0 } });
    await macMaterials({ courseId, action: "assign", picked: [mixed.id] });
    expect(posted.at(-1)?.pipeline).toMatchObject({ step: "assign", only: [mixed.id], sources: [{ id: mixed.id }, {class: "admin"}] });
    await putEntities([{ ...folder, data: { ...folder.data, course: { ...course, concepts: course.concepts.slice(0, 1) } } }]);
    finish(inFlight()[0].id, { ...proposal([]), step: "assign", assignments: [{ ...mixed, topic: "C1", week: 1 }] });
    await pollCourseJobs();
    expect(stored(keys.notes)).toContain("syllabus changed");
    expect(inFlight()).toHaveLength(0);
    writeValue(keys.schedule, "");
  });

  it("sorts visible files independently of processing ticks and rejects stale timetable and name matches", async () => {
    const folder = await makeCourse("CS1231S");
    const courseId = folder.id;
    const course = {code: "CS1231S", concepts: [{id: "C1", label: "Logic", week: 1}], weeks: [{n: 13, label: "Revision"}]};
    const [file, other, admin, held] = ["tut11ans_post.pdf", "tut02qns.pdf", "Admin/Schedule.md", "Admin/Private.md"].map((path, i) =>
      newEntity<"source", SourceData>("source", courseId, "", {
        name: path, path, class: i >= 2 ? "admin" : "problem", origin: "folder", fingerprint: String(i + 1).repeat(64),
        size: 12000, state: i === 1 ? "new" : "processed", modifiedAt: 1, addedAt: 1, seenAt: 1,
      }));
    await putEntities([{ ...folder, data: { ...folder.data, course } }, file, other, admin, held]);
    const review = () => macMaterials({courseId, action: "review", picked: []});
    const sort = () => macMaterials({courseId, action: "assign", picked: [file.id]});
    const done = async () => {
      finish(inFlight()[0].id, {...proposal([]), step: "assign", course: course.code, assignments: [file, other].map(s => ({
        id: s.id, fingerprint: s.data.fingerprint, week: 13, basis: "Schedule.md · Tutorial #11",
      }))});
      await pollCourseJobs();
    };
    await macMaterials({courseId, action: "sourcePlan", edit: {id: held.id, fingerprint: held.data.fingerprint, choice: {role: "hold"}}});
    expect(await review()).toMatchObject({inspection: {candidates: 0, runFiles: expect.arrayContaining([expect.objectContaining({id: file.id, canAssign: true})])}});
    await sort();
    expect(posted.at(-1)?.pipeline).toMatchObject({only: [file.id], sources: [{id: file.id}, {id: admin.id}]});
    await done();
    expect(await review()).toMatchObject({inspection: {runFiles: expect.arrayContaining([
      expect.objectContaining({id: file.id, week: 13, canAssign: false, assignment: "AI · Week 13 · Schedule.md · Tutorial #11"}),
      expect.objectContaining({id: other.id, week: 0}),
    ])}});
    expect((await db.entities.get(file.id))?.data).toMatchObject({state: "processed"});
    const unplaced = async () => expect(await review()).toMatchObject({inspection: {runFiles:
      expect.arrayContaining([expect.objectContaining({id: file.id, week: 0, canAssign: true})])}});
    await putEntities([{...file, data: {...file.data, path: "tut03ans_post.pdf"}}]);
    await unplaced();
    await putEntities([file, {...admin, data: {...admin.data, fingerprint: "b".repeat(64)}}]);
    await unplaced();
    await sort();
    await putEntities([admin]);
    await done();
    expect(stored(courseKeys(courseId).notes)).toContain("instructions changed");
  });

  it("uses automatic planning and the saved Mac lecture group on all-week runs and page rebuilds", async () => {
    const folder = await makeCourse("MA1521");
    const courseId = folder.id;
    const course = { code: "MA1521", concepts: [{ id: "C1", label: "Limits", week: 1 }] };
    const sources = ["L1 Week 01.pdf", "L2 Week 01.pdf", "Tutorial.pdf"].map((path, i) =>
      newEntity<"source", SourceData>("source", courseId, "", {
        name: path, path, class: "readable", origin: "folder", fingerprint: String(i + 1).repeat(64),
        size: 12000, state: "new", modifiedAt: 1, addedAt: 1, seenAt: 1,
      }, String(i)));
    await putEntities([{ ...folder, data: { ...folder.data, course } }, ...sources]);
    const review = await macMaterials({ courseId, action: "sourcePlan", edit: { lectureGroup: 1 } });
    expect(review).toMatchObject({ inspection: { groups: [1, 2], lectureGroup: 1, count: 2,
      inkDetail: "complete", handwriting: "balanced" }, orchestration: { config: { mode: "auto" } } });
    await macMaterials({ courseId, action: "process", preset: "saver", pending: ["0", "1", "2"] });
    expect(posted[0].pipeline).toMatchObject({ teaching:"balanced", reservePercent:0, roles:{}, planning:{rounds:1}, only: ["0", "2"], sources: [{ id: "0" }, { id: "2" }] });
    finish(inFlight()[0].id, { ...proposal([]), step: "process", proposal: undefined, processed: [] });
    await pollCourseJobs();
    await macMaterials({ courseId, action: "pages" });
    expect(posted.at(-1)?.pipeline).toMatchObject({ step: "pages", teaching:"balanced", sources: [{ id: "0" }, { id: "2" }] });
    for(const {pipeline} of posted) {
      expect(pipeline).not.toHaveProperty("handwriting");
      expect(pipeline).not.toHaveProperty("inkDetail");
    }
    await cancelCourseJob(inFlight()[0].id);
    await macMaterials({ courseId, action: "sourcePlan", edit: {teaching:"faithful"} });
    await macMaterials({ courseId, action: "pages" });
    expect(posted.at(-1)?.pipeline).toMatchObject({teaching:"faithful",inkDetail:"complete",handwriting:"balanced"});
    await cancelCourseJob(inFlight()[0].id);
  });

  it("keeps a chapter pending for later weeks and never widens a scheduled run",async()=>{
    const folder=await makeCourse("CS1010");
    const courseId=folder.id;
    const course={code:"CS1010",concepts:[{id:"C1",label:"Logic",week:1},{id:"C2",label:"Algorithms",week:2}]};
    const files=["Books/Text.pdf","Week 2/Lecture.pdf","Week 1/Late.pdf"].map((path,i)=>({
      path,sha256:String(i+1).repeat(64),class:"readable" as const,size:600000,mtime:1,
    }));
    await putEntities([{...folder,data:{...folder.data,course}},...files.slice(0,2).map((f,i)=>newEntity<"source",SourceData>("source",courseId,"",{
      name:f.path,path:f.path,class:f.class,origin:"folder",fingerprint:f.sha256,size:f.size,state:"new",modifiedAt:1,addedAt:1,seenAt:1
    },String(i)))]);
    await macMaterials({courseId,action:"sourcePlan",edit:{mode:"only",week:1}});
    const review=await macMaterials({courseId,action:"sourcePlan",edit:{id:"0",fingerprint:files[0].sha256,choice:{week:1,pages:"2-4"}}});
    expect(review).toMatchObject({inspection:{label:"Only Week 1",count:1}});
    await macMaterials({courseId,action:"process",preset:"saver",pending:["0","1"]});
    expect(posted[0].pipeline).toMatchObject({version:3,only:["0"],sourceWeeks:{"0":1},pageRanges:{"0":"2-4"},weekScope:[1]});
    finish(inFlight()[0].id,{...proposal([]),step:"process",proposal:undefined,processed:[
      {id:"0",parts:["2-4"],fingerprint:files[0].sha256,units:1,dropped:0,events:0}
    ],writeNext:[1,2]});
    await pollCourseJobs();
    expect(posted[1].pipeline).toMatchObject({step:"pages",weeksToRender:[1],weekScope:[1],
      sources:expect.arrayContaining([expect.objectContaining({id:"0",readParts:["2-4"],processed:files[0].sha256})])});
    await cancelCourseJob(inFlight()[0].id);
    expect((await courseSources(courseId)).find(s=>s.id==="0")?.data).toMatchObject({state:"changed",processed:{parts:["2-4"]}});
    expect(await macMaterials({courseId,action:"review"})).toMatchObject({inspection:{count:0}});
    writeValue(courseKeys(courseId).schedule,"08:00");
    const scan=await startScan(courseId,course.code,true);
    server.set(scan,{...server.get(scan)!,status:"done",output:JSON.stringify({version:1,course:course.code,folder:"test",found:true,files,skipped:[],scannedAt:2})});
    await pollCourseJobs();
    const late=(await courseSources(courseId)).find(s=>s.data.path===files[2].path)!;
    expect(posted.at(-1)?.pipeline).toMatchObject({only:[late.id],weekScope:[1]});
    await cancelCourseJob(inFlight()[0].id);
    writeValue(courseKeys(courseId).schedule,"");
  });

  it("prices a Mac week selection separately from the course scope without editing it or starting a run", async () => {
    const folder = await makeCourse("LinAlg");
    const courseId = folder.id;
    const weeks = [1, 3];
    const concepts = weeks.map(week => ({ id: "C" + week, label: "Topic " + week, week }));
    const sources = weeks.map(week => newEntity<"source", SourceData>("source", courseId, "", {
      path: "Week " + week + "/Notes.txt", name: "Notes.txt", class: "readable", origin: "folder",
      fingerprint: "f" + week, size: 4000 * week, state: "new", modifiedAt: 1, addedAt: 1, seenAt: 1,
    }, "s" + week));
    await putEntities([...sources, { ...folder, data: { ...folder.data, course: { code: "LinAlg", concepts } } }]);
    const review = { courseId, action: "review" as const };
    const weekOne = { ...review, draft: { week: 1, explicit: {} } };
    expect(await macMaterials(weekOne)).toMatchObject({
      inspection: { label: "All weeks", count: 2 },
      estimateScope: { label: "Only Week 1", ids: ["s1"] },
      presets: expect.arrayContaining([expect.objectContaining({ estimate: expect.objectContaining({ sourceTokens: 1000 }) })]),
    });
    await macMaterials({ courseId, action: "sourcePlan", edit: { mode: "only", week: 3 } });
    expect(await macMaterials(weekOne)).toMatchObject({ estimateScope: { ids: [] } });
    expect(await macMaterials({ ...review, draft: { week: 1, explicit: { s1: "f1" } } })).toMatchObject({
      estimateScope: { label: "Only Week 1", ids: ["s1"] },
      inspection: { label: "Only Week 3", count: 1 },
    });
    expect(await macMaterials(review)).toMatchObject({ inspection: { label: "Only Week 3", count: 1 } });
    expect(posted).toEqual([]);
  });

  it("prices the selected files and sends the saved Mac login, model, effort and reading options", async () => {
    const original = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/chat/catalog") return Response.json({ accounts: [{
        agent: "codex", id: "work", label: "Work", models: [
          { id: "gpt-6.3-astra", label: "Astra", efforts: ["medium", "high"] },
          { id: "hidden", label: "Disabled", efforts: [] },
        ],
      }] });
      if (url === "/api/prefs") return Response.json({ prefs: { "chat.disabledModels": { work: ["hidden"] } } });
      if (url === "/api/chat/pricing") return Response.json({ prices: { "gpt-6.3-astra": { input: 0.00001, output: 0.00003 } } });
      return original(url, init);
    });
    const folder = await makeCourse("CS2100");
    writeValue(courseKeys(folder.id).workflow,{...defaultWorkflow, mode:"manual"});
    const courseId = folder.id;
    const sources = ["a", "b"].map(id => newEntity<"source", SourceData>("source", courseId, "", {
      name: id, path: id + ".txt", class: "readable", origin: "folder", fingerprint: id, size: 4000,
      modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1,
    }, id));
    await putEntities([...sources, { ...folder, data: { ...folder.data, course: { code: "CS2100", concepts: [{ id: "C1", label: "Logic" }] } } }]);
    const config = { courseId, action: "configure", preset: "high" } as const;
    const configure = (change: NonNullable<Parameters<typeof macMaterials>[0]["change"]>, refreshCatalog = false) =>
      macMaterials({ ...config, picked: ["a"], change, refreshCatalog });
    const review = await configure({ account: "work", model: "gpt-6.3-astra" }, true);
    expect(review).toMatchObject({ selected: "high", accounts: [{ id: "work", models: [{ id: "gpt-6.3-astra" }] }],
      presets: expect.arrayContaining([expect.objectContaining({ id: "high", cost: expect.stringMatching(/^\$/),
        estimate: expect.objectContaining({ sourceTokens: 1000 }) })]) });
    await expect(configure({ account: "work", model: "hidden" })).rejects.toThrow("unavailable");
    await expect(configure({ effort: "max" })).rejects.toThrow("Unsupported");
    await configure({ effort: "medium" });
    await configure({ option: "fullBooks", enabled: false });
    await configure({ option: "holdScans", enabled: true });
    await expect(configure({ maxMathsPages: -2 })).rejects.toThrow("limit");
    expect(await configure({ maxMathsPages: 0 })).toMatchObject({
      presets: expect.arrayContaining([expect.objectContaining({ id: "high", maxMathsPages: 0, holdScans: true })]),
    });
    await expect(macMaterials({ courseId, action: "process", preset: "high", pending: ["a", "b"], picked: [] })).rejects.toThrow("syncing");
    await macMaterials({ courseId, action: "process", preset: "high", pending: ["a", "b"], picked: ["a"] });
    expect(posted[0]).toMatchObject({ agent: "codex", options: { account: "work", model: "gpt-6.3-astra", effort: "medium" },
      pipeline: { only: ["a"], reusePending: true, fullBooks: false, smallParts: true, holdScans: true, teaching:"balanced" } });
    expect(posted[0].pipeline).not.toHaveProperty("maxMathsPages");
    finish(inFlight()[0].id, { ...proposal([]), step: "process", skipped: [{ id: "a", reason: "Check the scan" }] });
    await pollCourseJobs();
    expect(stored(courseKeys(courseId).pipelineLast)).toContain("a · Check the scan");
    expect(currentNotices()).toContainEqual(expect.objectContaining({ message: expect.stringContaining("1 skipped"), tone: "done" }));
    expect((await courseSources(courseId)).find(s => s.id === "a")?.data.state).toBe("new");
    await configure({ maxMathsPages: -1 });
    await configure({ pipeline: true });
    expect(stored(courseKeys(courseId).processing).overrides.high).toEqual({ fullBooks: false, holdScans: true });
    await configure({ reset: true });
    expect(stored(courseKeys(courseId).processing).overrides).toEqual({});
  });

  it("refreshes the pipeline default for concept drafts and honors an automatic orchestrator exception", async () => {
    const { id: courseId } = await makeCourse("CS1231S");
    const opus = { agent: "claude", options: { account: "claude_work", model: "claude-opus-5-5", effort: "medium" } };
    const astra = { agent: "codex", options: { account: "codex_personal", model: "gpt-6.3-astra", effort: "high" } };
    writeValue("padsync.chat.defaultModel", opus);
    writeValue("padsync.ai.pipeline", opus);
    const send = fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url === "/api/prefs"
      ? Promise.resolve(Response.json({ prefs: { "ai.pipeline": astra } })) : send(url, init));
    const id = await macMaterials({ courseId, action: "concepts" }) as string;
    expect(posted[0]).toMatchObject({ ...astra, pipeline: { step: "concepts",
      roles: { planner: { model: "codex:codex_personal:gpt-6.3-astra", effort: "high" } } } });
    finish(id, proposal([{ id: "C1", label: "Proofs" }]));
    await pollCourseJobs();
    writeValue(courseKeys(courseId).models, {
      base: { model: "claude:claude_work:claude-opus-5-5" }, roles: { planner: {} }, fallbacks: [], escalate: true,
    });
    await macMaterials({ courseId, action: "concepts", jobId: id, note: "Include logic" });
    expect(posted[1]).toMatchObject({ agent: "codex", options: { model: "gpt-6.3-astra", effort: "high" } });
    expect(posted[1].pipeline?.roles).not.toHaveProperty("planner");
    expect(stored("padsync.chat.defaultModel")).toEqual(opus);
  });

  it("saves model exceptions globally, keeps overrides local and pins the models for follow-ups", async () => {
    const original = fetch;
    let saved: unknown;
    let offline = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/chat/catalog") return Response.json({ accounts: [{
        id: "work", agent: "codex", label: "Work", models: ["alpha", "beta"].map(id => ({ id, label: id, efforts: ["high"] })),
      }] });
      if (url === "/api/prefs") {
        if (init?.method === "PUT") {
          if (offline) return Response.json({ error: "Could not sync" }, { status: 500 });
          const body = JSON.parse(String(init.body));
          expect(body.key).toBe("ai.pipeline");
          saved = body.value;
        }
        return Response.json({ prefs: { "ai.pipeline": saved } });
      }
      return original(url, init);
    });
    const a = await makeCourse("MA01");
    const b = await makeCourse("MA02");
    await putEntities([newEntity<"source", SourceData>("source", b.id, "", {
      name: "Week 1", path: "Week 1.txt", class: "readable", origin: "folder", fingerprint: "lecture", size: 4000,
      modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1,
    })]);
    const change = (courseId: string, modelEdit: NonNullable<Parameters<typeof macMaterials>[0]["modelEdit"]>) =>
      macMaterials({ action: "models", courseId, refreshCatalog: true, modelEdit });
    const alpha = { model: "codex:work:alpha", effort: "high" };
    const beta = { model: "codex:work:beta" };
    const selection = { base: alpha, roles: { writer: beta }, escalate: false, fallbacks: [] };
    await change(a.id, { selection, saveDefault: true });
    expect(stored(courseKeys(a.id).models)).toBe("pipeline");
    expect(saved).toMatchObject({ agent: "codex", options: { model: "alpha", account: "work", effort: "high" },
      tasks: { roles: { writer: beta }, escalate: false } });
    localStorage.removeItem("padsync.ai.pipeline");
    const job = await startPipeline(b, "process");
    expect(posted[0].pipeline).toMatchObject({ roles: { planner: alpha, reader: alpha, writer: beta, reviewer: alpha }, escalate: false });
    expect(stored("padsync.courseJobs")[0].processing.model).toBeUndefined();
    await change(b.id, { selection: { ...selection, roles: {} } });
    await change(a.id, { selection: { ...selection, roles: {} }, saveDefault: true });
    finish(job, { ...proposal([]), step:"process", proposal:undefined, deferredWeeks:[2] });
    await pollCourseJobs();
    expect(posted[1].options.model).toBe("beta");
    await cancelCourseJob(inFlight()[0].id);
    await change(a.id, { selection: { ...selection, base: beta, roles: {} }, saveDefault: true });
    offline = true;
    await expect(change(b.id, { selection, saveDefault: true })).rejects.toThrow("Could not sync");
    expect(stored(courseKeys(b.id).models)).toMatchObject({ base: alpha, roles: {} });
    const manual = { ...defaultWorkflow, mode: "manual" as const };
    await macMaterials({ courseId: b.id, action:"workflow", workflow:manual });
    await macMaterials({ courseId: b.id, action:"configure", preset:"saver" });
    await startPipeline(b, "concepts");
    expect(posted[2].options.model).toBe("alpha");
    await cancelCourseJob(inFlight()[0].id);
    await change(b.id, { selection: "pipeline" });
    await startPipeline(b, "concepts");
    expect(posted[3].options.model).toBe("beta");
    await cancelCourseJob(inFlight()[0].id);
  });

  it("keeps course presets independent and pins a run’s model and writing choices across follow-ups", async () => {
    const a = await makeCourse("CS3230");
    writeValue(courseKeys(a.id).workflow,{...defaultWorkflow, mode:"manual"});
    const b = await makeCourse("MA1521");
    writeValue(courseKeys(b.id).workflow,{...defaultWorkflow, mode:"manual"});
    const model = { agent: "codex", options: { account: "codex_work", model: "test-model", effort: "high" } };
    const fallbacks = [{ agent: "claude", options: { model: "sonnet" } }];
    writeValue(courseKeys(a.id).processing, { selected: "high", overrides: { high: { model, fallbacks } } });
    const job = await startPipeline(a, "process");
    expect(posted[0]).toMatchObject({ ...model, pipeline: { fallbacks, smallParts: true, fullBooks: true, commentary: true } });
    expect(posted[0].pipeline?.plainFirst).toBeFalsy();
    writeValue(courseKeys(a.id).processing, { selected: "saver", overrides: {} });
    const routing = { primary: "claude:claude:sonnet", mechanical: "primary", fallbacks: [] };
    finish(job, { ...proposal([]), step: "process", proposal: undefined, deferredWeeks: [3], routing });
    await pollCourseJobs();
    expect(posted[1]).toMatchObject({ ...model, pipeline: { step: "pages", routing, fallbacks, commentary: true, weeksToRender: [3] } });
    await cancelCourseJob(inFlight()[0].id);
    writeValue(courseKeys(a.id).policy, { adaptive: true, mechanicalModel: "primary", maxTokens: 32000 });
    await startPipeline(a, "process");
    expect(posted[2].pipeline).toMatchObject({ policy: { adaptive: false, mechanicalModel: "primary", maxTokens: 32000 }, commentary: false, fullBooks: false, smallParts: false });
    expect(posted[2].pipeline).not.toHaveProperty("plainFirst");
    expect(posted[2].pipeline).not.toHaveProperty("study");
    await startPipeline(b, "process");
    expect(posted[3].pipeline).toMatchObject({ commentary: true });
    expect(posted[3].pipeline).not.toHaveProperty("plainFirst");
    for (const pending of inFlight()) await cancelCourseJob(pending.id);
  });

  it("proposes two courses' concepts at once and applies each when it's done", async () => {
    const a = await makeCourse("CS2040S");
    const b = await makeCourse("MA1521");
    const ja = await startPipeline(a, "concepts");
    const jb = await startPipeline(b, "concepts");
    expect(posted.map(({ kind, notebookId }) => ({ kind, notebookId }))).toEqual([{ kind: "pipeline", notebookId: a.id }, { kind: "pipeline", notebookId: b.id }]);
    expect(inFlight().map((j) => j.id)).toEqual([ja, jb]);

    // B finishes first: its proposal is kept for review, A goes on.
    const tokenUsage = { calls: 1, reported: 1, input: 435, output: 60, phases: {} };
    finish(jb, { ...proposal([{ id: "C1", label: "Limits" }]), tokenUsage });
    await pollCourseJobs();
    expect(stored(courseKeys(b.id).runs)[0]).toMatchObject({ jobId: jb, tokenUsage });
    expect(stored(courseKeys(b.id).proposal)).toMatchObject({ jobId: jb, result: { proposal: { added: ["C1"] } } });
    expect(stored(courseKeys(a.id).proposal)).toBeNull();
    expect(inFlight().map((j) => j.id)).toEqual([ja]);

    finish(ja, proposal([{ id: "C1", label: "Arrays" }, { id: "C2", label: "Sorting" }]));
    await pollCourseJobs();
    expect(stored(courseKeys(a.id).proposal).result.proposal.added).toEqual(["C1", "C2"]);
    expect(inFlight()).toEqual([]);
  });

  it("keeps a supplementary file out of runs, topics and lessons until you use it again", async () => {
    const { nativeSources } = await import("@/lib/mac-sources");
    const { pendingFiles } = await import("@/lib/sources");
    const course = await makeCourse("LinAlg");
    const save = { ...course, data: { ...course.data, course: { code: "LinAlg", concepts: [{ id: "C1", label: "Vectors", week: 1 }] } } };
    await putEntities([save]);
    writeValue(courseKeys(course.id).workflow, { ...defaultWorkflow, mode: "manual" });
    const file = (name: string, more: Partial<SourceData> = {}) => newEntity("source", course.id, course.id, { name, path: name, class: "readable", origin: "folder", fingerprint: "f-" + name,
      size: 900_000, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1, ...more } as SourceData);
    const slides = file("Week 1.pdf"), sheet = file("Formulas.pdf", { state: "processed", processed: { fingerprint: "f-Formulas.pdf", at: 1 } });
    const book = file("Linear algebra.pdf", { textbook: "f-Linear algebra.pdf" });
    await putEntities([slides, sheet, book]);
    expect(pendingFiles(await courseSources(course.id))).toEqual({ count: 1, reasons: ["1 new"] });
    // Both versions still match, but the desktop has since recognized one as a textbook.
    const direct = { [slides.id]: slides.data.fingerprint, [book.id]: book.data.fingerprint };
    await expect(startPipeline(save, "process", { only: Object.keys(direct) }, {
      direct, request: { id: "phone", courseId: course.id, kind: "pipeline", target: "browser" },
    })).rejects.toThrow("textbook or supplementary");
    expect(inFlight()).toEqual([]);
    await nativeSources({ courseId: course.id, op: "use", use: "supplementary", file: sheet.id });

    const sent = () => posted.at(-1)!.pipeline as { only?: string[]; sources: { id: string; state: string; processed?: string }[] };
    const run = await startPipeline(save, "process");
    // Only the slides are read. The book still goes along for the pages, and what was read from the sheet doesn't.
    expect(sent().only).toEqual([slides.id]);
    expect(sent().sources.map((s) => s.id).sort()).toEqual([slides.id, sheet.id, book.id].sort());
    expect(sent().sources.find((s) => s.id === sheet.id)).toMatchObject({ state: "new" });
    expect(sent().sources.find((s) => s.id === sheet.id)).not.toHaveProperty("processed");
    await cancelCourseJob(run);
    await cancelCourseJob(await startPipeline(save, "concepts"));
    expect(sent().sources.map((s) => s.id)).not.toContain(sheet.id);

    await nativeSources({ courseId: course.id, op: "use", use: "lessons", file: sheet.id });
    await cancelCourseJob(await startPipeline(save, "pages", { weeksToRender: [1] }));
    expect(sent().sources.find((s) => s.id === sheet.id)).toMatchObject({ state: "processed", processed: "f-Formulas.pdf" });

    // Called a textbook, the sheet goes with every week; the book the Mac found, called an ordinary file, is read again.
    await nativeSources({ courseId: course.id, op: "use", use: "textbook", file: sheet.id });
    await nativeSources({ courseId: course.id, op: "use", use: "lessons", file: book.id });
    expect(pendingFiles(await courseSources(course.id)).count).toBe(2);
    await startPipeline(save, "pages", { weeksToRender: [1] });
    expect(sent().sources.find((s) => s.id === sheet.id)).toMatchObject({ book: true });
    expect(sent().sources.find((s) => s.id === book.id)).toMatchObject({ book: false, state: "new" });
    expect(sent().sources.find((s) => s.id === slides.id)).not.toHaveProperty("book");
  });

  it("reviews a revised lesson, goes back when it's discarded or cancelled, and says what a rewrite takes", async () => {
    const { nativeSources } = await import("@/lib/mac-sources");
    const { id: courseId } = await makeCourse("LinAlg");
    const save = async (course: object) => {
      const row = (await db.entities.get(courseId)) as FolderEntity;
      await putEntities([{ ...row, data: { ...row.data, course: { ...row.data.course!, ...course } } }]);
    };
    await save({ concepts: [{ id: "C1", label: "Vectors", week: 1 }, { id: "C1.10", label: "Projections", parent: "C1" }] });
    const pages = (text: string) => [{ doc: "linalg/w01/reference", week: 1, kind: "reference" as const, title: "LinAlg · Week 1 Lesson", solutions: {},
      html: `<section data-concept="C1.10"><h2>Projections</h2><p>${text}</p></section>` }];
    const counts = (input: number, output: number) => ({ input, output, calls: 1 });
    const result = (text: string, more: Partial<PipelineResult> = {}): PipelineResult => ({ ...proposal([]), step: "pages", proposal: undefined, pages: pages(text), ...more });
    const usage = { ...counts(227_000, 90_000), calls: 3, reported: 3, phases: { write: counts(57_000, 48_000), check: counts(70_000, 10_000), outline: counts(100_000, 32_000) } };

    const first = await startPipeline((await db.entities.get(courseId)) as FolderEntity, "pages", { weeksToRender: [1], commentary: true });
    finish(first, result("First.", { tokenUsage: usage }));
    await pollCourseJobs();
    expect(await courseNotebooks(courseId)).toHaveLength(1);
    const status = async () => await nativeSources({ courseId, op: "status" }) as { lessons: unknown[]; queue: { id: string }[] };
    expect((await status()).lessons).toEqual([{ id: "1", week: 1, topics: [{ id: "C1", label: "Vectors" }, { id: "C1.10", label: "Projections" }],
      usage: "Expect about 185k tokens, which is what Week 1 used last time.", textbook: "Choosing the textbook parts again adds about 132k tokens." }]);

    const before = posted.length;
    const preview = await nativeSources({ courseId, op: "weekEstimate", week: 1 }) as { job: { files: { text: string }[] } };
    expect(JSON.parse(preview.job.files[0].text)).toMatchObject({ step: "pages", weeksToRender: [1], commentary: true });
    expect(posted).toHaveLength(before);

    // Nothing of yours is on the page, and it still waits for you.
    const revised = await nativeSources({ courseId, op: "revise", week: 1, section: "C1.10", note: " Simpler " }) as string;
    expect(posted.at(-1)!.pipeline).toMatchObject({ weeksToRender: [1], commentary: true, revise: { instruction: "Simpler", concepts: ["C1.10"] } });
    finish(revised, result("Simpler.", { change: "revise", tokenUsage: { ...usage, phases: { write: counts(10, 10) } } }));
    await pollCourseJobs();
    expect((await status()).queue.map((q) => q.id)).toEqual([revised]);
    await nativeSources({ courseId, op: "discard", jobId: revised });
    expect((await status()).queue).toEqual([]);

    const rewritten = await nativeSources({ courseId, op: "scratch", week: 1, textbook: true }) as string;
    expect(posted.at(-1)!.pipeline).toMatchObject({ rewrite: { textbook: true }, discarded: [revised] });
    await cancelCourseJob(rewritten);
    await nativeSources({ courseId, op: "render", week: 1 });
    expect(posted.at(-1)!.pipeline).toMatchObject({ discarded: [revised, rewritten] });
    expect(posted.at(-1)!.pipeline).not.toHaveProperty("revise");
    // A revision's few tokens don't pass for what a lesson takes.
    expect(stored(courseKeys(courseId).lessonUsage)).toEqual({ 1: { lesson: 185_000, textbook: 132_000 } });
    await expect(nativeSources({ courseId, op: "revise", week: 1, note: " " })).rejects.toThrow("Say what to change");
  });

  it("applies a processed result once, however many polls see it finish", async () => {
    const a = await makeCourse("CS2040S");
    writeValue(courseKeys(a.id).workflow,{...defaultWorkflow, mode:"manual"});
    const id = await startPipeline(a, "process");
    finish(id, { ...proposal([]), step: "process", proposal: undefined, deferredWeeks: [3] });
    await Promise.all([pollCourseJobs(), pollCourseJobs(), pollCourseJobs()]);
    const course = (await db.entities.get(a.id)) as FolderEntity;
    expect(course.data.course?.applied).toEqual([id]);
    expect(await db.events.where("notebookId").equals(a.id).filter((e) => e.type === "pipeline_apply").count()).toBe(1);
    expect(stored(courseKeys(a.id).deferred)).toEqual([3]);
  });

  it("keeps a finished run for review if picture transfer fails before publication", async () => {
    const { nativeSources } = await import("@/lib/mac-sources");
    const { pendingReviews } = await import("@/lib/course-jobs");
    const folder = await makeCourse("CS1231S");
    const courseId = folder.id;
    const jobId = await startPipeline(folder, "pages");
    const picture = "c".repeat(32);
    const page = { doc: "CS1231S/w01/reference", week: 1, kind: "reference" as const, title: "Logic", solutions: {},
      html: `<section data-concept="C1"><h2>Logic</h2><p>Proofs</p><img src="#picture-${picture}" alt="Diagram"></section>` };
    finish(jobId, { ...proposal([]), proposal: undefined, step: "pages", pages: [page] });
    const api = fetch;
    let online = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => url.includes("/pictures?")
      ? online ? Response.json({ pictures: { [picture]: { mime: "image/png", data: "QUJD" } } }) : new Response("", { status: 503 })
      : api(url, init));
    await pollCourseJobs();
    expect(inFlight()).toEqual([]);
    expect(await pendingReviews(courseId)).toMatchObject([{ jobId, result: { pages: [page] } }]);
    expect(await courseNotebooks(courseId)).toHaveLength(0);
    online = true;
    const { signature } = await nativeSources({ courseId, op: "reviewPlan", jobId }) as { signature: string };
    await nativeSources({ courseId, op: "apply", jobId, signature });
    expect(await courseNotebooks(courseId)).toHaveLength(1);
    expect(await pendingReviews(courseId)).toEqual([]);
    expect(posted).toHaveLength(1);
  });

  it("keeps a failure's reason for the course's Sources page", async () => {
    const a = await makeCourse("CS2040S");
    const id = await startScan(a.id, "CS2040S");
    server.set(id, { ...server.get(id)!, status: "error", error: "No such folder" });
    await pollCourseJobs();
    expect(stored(courseKeys(a.id).notes)).toBe("Could not scan the folder: No such folder");
    expect(inFlight()).toEqual([]);
  });

  it("applies a 1,000-file scan sent as scan.json, and says when a scan was partial (PS-031, PS-032)", async () => {
    const a = await makeCourse("CS2040S");
    const id = await startScan(a.id, "CS2040S");
    const files = Array.from({ length: 1000 }, (_, i) => ({ path: `${"Lecture recordings and slides for week ".repeat(4)}${i}/notes ${i}.pdf`, size: 1, mtime: 1, sha256: String(i).padStart(64, "0"), class: "readable" }));
    const scan = { version: 1, course: "CS2040S", folder: "/x", found: true, files, skipped: ["Locked/ (EACCES)"], scannedAt: 1, complete: false, unreadableDirs: ["Locked"] };
    expect(JSON.stringify(scan).length).toBeGreaterThan(200_000);
    server.set(id, { ...server.get(id)!, status: "done", output: "1000 file(s), partial scan: see scan.json", resultFiles: [{ path: "scan.json", text: JSON.stringify(scan) }] });
    await pollCourseJobs();
    expect(await courseSources(a.id)).toHaveLength(1000);
    expect(stored(courseKeys(a.id).scanLast)).toContain("partial scan");
    expect(inFlight()).toEqual([]);
  });

  it("forgets a cancelled job", async () => {
    const a = await makeCourse("CS2040S");
    const id = await startPipeline(a, "concepts");
    await cancelCourseJob(id);
    expect(inFlight()).toEqual([]);
    expect(server.get(id)?.status).toBe("cancelled");
  });

  it("imports an older review once and removes only the job displayed", async () => {
    const { pendingReviews, queueReview, removeReview } = await import("@/lib/course-jobs");
    const { id } = await makeCourse("Import");
    const key = courseKeys(id).refresh;
    const old = { jobId: "old", result: proposal([]) };
    writeValue(key, old);
    await queueReview(id, { ...old, jobId: "next" });
    await Promise.all([pendingReviews(id), pendingReviews(id)]);
    expect(stored(key)).toBeNull();
    expect((await pendingReviews(id)).map(r => r.jobId)).toEqual(["old", "next"]);
    writeValue(key, old); // interrupted cleanup after a successful import
    expect(await pendingReviews(id)).toHaveLength(2);
    await removeReview(id, "old");
    expect((await pendingReviews(id)).map(r => r.jobId)).toEqual(["next"]);
    await removeReview(id, "next");
    expect(await db.meta.get(key)).toBeUndefined();
  });

  it("combines active and saved runs, preferring explicit steps over translated titles", async () => {
    const { pipelineRuns } = await import("@/lib/pipeline-runs");
    const remote = { id: "other", question: "Propose something", options: { pipelineStep: "assign" as const },
      createdAt: new Date(99).toISOString(), status: "queued" as const, output: "", error: null };
    const local = { id: "local", kind: "plan" as const, at: 20, code: "X", courseId: "x" };
    const history = [{ jobId: "local", kind: local.kind, at: 20, summary: "saved" }];
    const jobs = [remote, { ...remote, id: "old", options: undefined }];
    const { runs, selected } = pipelineRuns(history, [local], jobs);
    expect(runs.map(r => r.kind)).toEqual(["assign", "concepts", "plan"]);
    expect(selected).toMatchObject({ jobId: "local", summary: "saved", live: true });
    expect(pipelineRuns(history, [local], jobs, "other").selected).toMatchObject({ observed: true, queued: true });
    expect(pipelineRuns([], [local], []).selected?.jobId).toBe("local");
  });

  it("keeps a finished workspace closed to controls while history and the publishing client catch up", async () => {
    const { pipelineRuns } = await import("@/lib/pipeline-runs");
    const current = { id: "one", kind: "process" as const, at: 20, code: "X", courseId: "x" };
    const stale = { id: current.id, question: "Process X", createdAt: new Date(20).toISOString(),
      status: "running" as const, output: "", error: null };
    const queued = { ...stale, id: "two", status: "queued" as const };
    for (const status of ["done", "error", "cancelled"] as const) {
      const finished = new Map([[current.id, status]]);
      for (const local of [[current], []]) {
        const list = pipelineRuns([], local, [stale, queued], current.id, finished);
        expect(list.selected).toMatchObject({ status, live: false, observed: false, queued: false });
        expect(list.runs.find(r => r.jobId === queued.id)).toMatchObject({ live: true, observed: true, queued: true });
      }
    }
  });

  it("discards a malformed answer instead of retrying it on every poll", async () => {
    const { addStudyJob, pendingTools, pollStudyJob } = await import("@/lib/study-jobs");
    const course = await makeCourse("Incomplete");
    const job = { jobId: "broken", kind: "followup" as const, concept: "C", checkId: "check" };
    addStudyJob(course.id, job);
    server.set(job.jobId, { status: "done", output: "", error: null, createdAt: "",
      resultFiles: [{ path: "follow-up.json", text: "null" }] });
    expect(await pollStudyJob(course, job)).toMatchObject({ kind: "failed" });
    expect(pendingTools(course.id)).toEqual([]);
  });

  it("retains a study job on a failed save and shares one retry between concurrent polls", async () => {
    const { addStudyJob, pendingTools, pollStudyJob } = await import("@/lib/study-jobs");
    const followUps = await import("@/lib/follow-ups");
    const course = await makeCourse("Study");
    const job = { jobId: "follow", kind: "followup" as const, concept: "C", checkId: "check" };
    addStudyJob(course.id, job);
    server.set(job.jobId, { status: "done", output: "", error: null, createdAt: "",
      resultFiles: [{ path: "follow-up.json", text: '{"prompt":"Q","solution":"A"}' }] });
    const save = vi.spyOn(followUps, "saveFollowUpProblem").mockRejectedValueOnce(new Error("Write failed"))
      .mockResolvedValue({ notebookId: "book", sectionId: "section" });
    try {
      await expect(pollStudyJob(course, job)).rejects.toThrow("Write failed");
      expect(pendingTools(course.id)).toEqual([job]);
      const results = await Promise.all([pollStudyJob(course, job), pollStudyJob(course, job)]);
      expect(results[0]).toMatchObject({ notebookId: "book" });
      expect(await pollStudyJob(course, job)).toBeUndefined();
      expect(save).toHaveBeenCalledTimes(2);
      expect(pendingTools(course.id)).toEqual([]);
    } finally { save.mockRestore(); }
  });

  it("queues independent reviews without overwriting earlier work or duplicating a job", async () => {
    const {queueReview,pendingReviews}=await import("@/lib/course-jobs");
    const course=await makeCourse("Q");
    const a={jobId:"a",result:proposal([])},b={...a,jobId:"b"};
    await Promise.all([queueReview(course.id,a),queueReview(course.id,b)]);
    await queueReview(course.id,a);
    expect((await pendingReviews(course.id)).map(r=>r.jobId)).toEqual(["a","b"]);
  });

  it("starts one scheduled scan after the configured hour even across repeated wakeups", async () => {
    const { scheduledScans } = await import("@/lib/course-jobs");
    const a = await makeCourse("CS3230");
    writeValue(courseKeys(a.id).schedule,"07:15");
    await scheduledScans(new Date(2026,1,3,7,14));
    expect(posted).toHaveLength(0);
    await scheduledScans(new Date(2026,1,3,7,15));
    expect(posted).toHaveLength(1);
    const id = [...server.keys()][0];
    await cancelCourseJob(id);
    await scheduledScans(new Date(2026,1,3,8,0));
    expect(posted).toHaveLength(1);
  });

  it("publishes checked pages while running, ignoring drafts, repeats and existing work", async () => {
    const a = await makeCourse("CS1231S");
    const id = await startPipeline(a, "pages");
    server.get(id)!.status = "running";
    const page = { doc:"w5-overview", week:5, kind:"overview", title:"Early", html:'<section data-concept="C1"><p>First</p></section>', solutions:{} };
    let state = "draft";
    const original = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => url.includes("/workspace") ?
      Response.json({ rows:[{key:"page/" + page.doc, revision:1, data: JSON.stringify({page,state,warnings:[]})}] }) : original(url,init));
    await pollCourseJobs();
    expect(await courseNotebooks(a.id)).toHaveLength(0);
    state = "ready";
    await pollCourseJobs();
    const [nb] = await courseNotebooks(a.id);
    expect(nb.data.doc).toBe(page.doc);
    page.html = page.html.replace("First","Changed");
    await pollCourseJobs();
    expect(await courseNotebooks(a.id)).toHaveLength(1);
    expect(JSON.stringify(await db.entities.where("notebookId").equals(nb.id).toArray())).not.toContain("Changed");
    await cancelCourseJob(id);
  });

  it("links finished process jobs directly to the generated week notebooks", async () => {
    const a = await makeCourse("CS2040S");
    writeValue(courseKeys(a.id).workflow,{...defaultWorkflow, mode:"manual"});
    const id = await startPipeline(a, "process");
    const html = (concept: string) => `<section data-concept="${concept}"><h2>${concept}</h2><p>Content</p></section>`;
    finish(id, {
      ...proposal([]),
      step: "process",
      proposal: undefined,
      pages: [
        { doc: "w5-overview", week: 5, kind: "overview", title: "CS2040S · Week 5 Overview", html: html("C1"), solutions: {} },
        { doc: "w5-ref", week: 5, kind: "reference", title: "CS2040S · Week 5 Reference", html: html("C1"), solutions: {} },
      ],
    });
    await pollCourseJobs();
    const [notice] = currentNotices();
    expect(notice).toBeDefined();
    expect(notice.tone).toBe("done");
    expect(notice.href).toMatch(/^\/notebook\?id=/);
    expect(notice.links?.map((l) => l.label)).toEqual(["Week 5 Overview", "Week 5 Reference"]);
    expect(notice.links?.every((l) => l.href.startsWith("/notebook?id=") && !!l.notebookId)).toBe(true);
  });

  it("puts a page's pictures in its notebook, and marks the textbook it found", async () => {
    const a = await makeCourse("LINALG");
    writeValue(courseKeys(a.id).workflow, { ...defaultWorkflow, mode: "manual" });
    await putEntities([newEntity<"source", SourceData>("source", a.id, "", {
      name: "Linear algebra.pdf", path: "Linear algebra.pdf", class: "readable", origin: "folder", fingerprint: "print", size: 100, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1,
    }, "book")]);
    const id = await startPipeline(a, "process");
    expect(posted.at(-1)!.pipeline).toMatchObject({ pictures: true });
    const name = "a".repeat(32);
    const jobs = globalThis.fetch;
    const pictures = vi.fn(async () => new Response(JSON.stringify({ pictures: { [name]: { mime: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" } } })));
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => (url.startsWith(`/api/jobs/${id}/pictures?ids=${name}`) ? pictures() : jobs(url, init))));
    finish(id, {
      ...proposal([]), step: "process", proposal: undefined, books: [{ id: "book", fingerprint: "print" }],
      pages: [{ doc: "w1-ref", week: 1, kind: "reference", title: "LINALG · Week 1 Reference", html: `<section data-concept="C1"><h2>C1</h2><img src="#picture-${name}" alt="Slide 5"></section>`, solutions: {} }],
    });
    await pollCourseJobs();
    const [nb] = await courseNotebooks(a.id);
    const rows = JSON.stringify(await db.entities.where("notebookId").equals(nb.id).toArray());
    expect(rows).toContain("data:image/gif;base64,R0lGOD");
    expect(rows).not.toContain("#picture-");
    expect((await courseSources(a.id))[0].data.textbook).toBe("print");
  });

  it("explains earlier source and picture notes without counting them as failed files", () => {
    const note = "C3.1 · missing evidence · The supplied pages only give examples.";
    const lines = [note, note, "Week 2 · C4.3 · source note · Only the outline is here.",
      "Week 2: left out its pictures (too big for one result)",
      "Week 2: Reference C3: 1 picture is named but not shown", "Week 2: 4 more like these"];
    const summary = courseWarnings(lines);
    expect(summary.issues).toEqual([]);
    expect(summary.advice.join(" ")).toMatch(/Week 2.*reprocess them.*2 topics/);
    expect(summary.details).toHaveLength(5);
    expect(summary.details.join(" ")).toContain("Lesson C3");
    const job = { courseId: "c1", code: "LinAlg", kind: "process" as const };
    expect(pipelineCompletionNotice(job, { pages: [] }, lines)).toMatchObject({ tone: "done", message: expect.stringContaining("Notes to review") });
    const failed = [...lines, "slides.pdf: unreadable"];
    expect(courseWarnings(failed).issues).toEqual(["slides.pdf: unreadable"]);
    expect(pipelineCompletionNotice(job, { pages: [] }, failed)).toMatchObject({ tone: "error", message: expect.stringContaining("(1 problem)") });
  });

  it("falls back to Study pages when no notebooks were generated, and keeps See why alongside notebooks on warnings", () => {
    const none = pipelineCompletionNotice({ courseId: "c1", code: "CS2040S", kind: "process" }, { pages: [] }, []);
    expect(none.href).toBe("/sources?course=c1&panel=pages");
    expect(none.action).toBe("Open");
    expect(none.links).toBeUndefined();

    const warned = pipelineCompletionNotice(
      { courseId: "c1", code: "CS2040S", kind: "process" },
      { pages: [{ notebookId: "nb1", title: "CS2040S · Week 2 Overview", created: true, added: 3, updated: 0, orphaned: 0, removed: 0 }] },
      ["slides.pdf: OCR warning"],
    );
    expect(warned.tone).toBe("error");
    expect(warned.links).toEqual([
      { label: "Week 2 Overview", href: "/notebook?id=nb1", notebookId: "nb1" },
      { label: "See why", href: "/sources?course=c1&panel=pages" },
    ]);
  });

  it("records the exact queued source count for ticked vs all unprocessed sources", async () => {
    const a = await makeCourse("CS2040S");
    const mk = (id: string, state: SourceData["state"]) =>
      newEntity<"source", SourceData>("source", a.id, "", {
        name: `${id}.pdf`, path: `${id}.pdf`, class: "readable", origin: "folder", fingerprint: id, size: 100, modifiedAt: 1, state, addedAt: 1, seenAt: 1,
      }, id);
    await putEntities([mk("s1", "new"), mk("s2", "new"), mk("s3", "changed"), mk("s4", "processed"), mk("s5", "deleted")]);

    const jOne = await startPipeline(a, "process", { only: ["s1"] });
    expect(inFlight().find((j) => j.id === jOne)?.count).toBe(1);
    expect(processButtonLabel({ todoCount: 3, pickedCount: 0, job: { kind: "process", count: 1 } })).toBe("Process 1 source");

    await cancelCourseJob(jOne);
    const jAll = await startPipeline(a, "process");
    expect(inFlight().find((j) => j.id === jAll)?.count).toBe(3);
    expect(processButtonLabel({ todoCount: 3, pickedCount: 0, job: { kind: "process", count: 3 } })).toBe("Process 3 sources");
    expect(processButtonLabel({ todoCount: 0, pickedCount: 0 })).toBe("Process sources");
    expect(processButtonLabel({ todoCount: 4, pickedCount: 2 })).toBe("Process 2 ticked");
  });

  // Pages sooner (course generation plan 3.1, 3.2, 3.4).
  it("sends the weeks most urgent first and a Process run's new weeks plain first, then queues what a run left", async () => {
    const folder = await makeCourse("CS1231S");
    writeValue(courseKeys(folder.id).workflow,{...defaultWorkflow, mode:"manual"});
    const now = Date.now();
    const monday = (days: number) => new Date(now + days * 86_400_000).toISOString().slice(0, 10);
    await putEntities([{ ...folder, data: { ...folder.data, course: { code: "CS1231S", concepts: [{ id: "C5", label: "R", week: 5 }], weeks: [{ n: 4, from: monday(-10) }, { n: 5, from: monday(-2) }, { n: 6, from: monday(5) }, { n: 3, from: monday(-17) }] } } }]);
    const course = (await db.entities.get(folder.id)) as FolderEntity;
    const id = await startPipeline(course, "process", { plainFirst: true });
    expect(posted[0].pipeline).toMatchObject({ step: "process", urgency: [5, 6, 4, 3], plainFirst: true, inkWeeks: [] });
    finish(id, { version: 1, step: "process", course: "CS1231S", processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [7], staleWeeks: [6], writeNext: [5, 6], touched: [], warnings: [] });
    await pollCourseJobs();
    expect(posted[1].pipeline).toMatchObject({ step: "pages", weeksToRender: [5, 6, 7], urgency: [5, 6, 4, 3] });
    expect(posted[1].pipeline).not.toHaveProperty("plainFirst");
    expect(inFlight().map((j) => (j as { chain?: number }).chain)).toEqual([1]);
  });

  it("stops following on after MAX_CHAIN jobs, leaving the button", async () => {
    const { MAX_CHAIN, chainedWeeks } = await import("@/lib/course-jobs");
    expect(chainedWeeks({ deferredWeeks: [3], staleWeeks: [3, 4], writeNext: [5] })).toEqual([5, 3, 4]);
    const course = await makeCourse("MA1521");
    const id = await startPipeline(course, "pages", { weeksToRender: [1] }, { chain: MAX_CHAIN });
    finish(id, { version: 1, step: "pages", course: "MA1521", processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [2], touched: [], warnings: [] });
    await pollCourseJobs();
    expect(posted).toHaveLength(1);
    expect(stored(courseKeys(course.id).deferred)).toEqual([2]);
  });
});


describe("a run's place from its progress lines (performance plan 2.2)", () => {
  it("reads the last (i/n) line: i - 1 done, and whether it counts weeks or sources", async () => {
    const { runFraction, etaMs } = await import("@/lib/course-jobs");
    expect(runFraction("Reading 3 slide decks\n(1/3) a.pdf\n(2/3) b.pdf: pictures")).toEqual({ done: 1, total: 3, stage: "sources" });
    expect(runFraction("(3/3) c.pdf\nDrafting\n(2/5) Week 4\nWeek 4: pages")).toEqual({ done: 1, total: 5, stage: "weeks" });
    expect(runFraction("The Mac is working")).toBeNull();
    // Two of five weeks took 4 minutes: three more take about 6.
    expect(etaMs({ done: 2, total: 5, stage: "weeks", since: 0 }, 240_000)).toBe(360_000);
    expect(etaMs({ done: 0, total: 5, stage: "weeks", since: 0 }, 240_000)).toBeNull();
  });
});

describe("course automation on the collecting desktop", () => {
  it("returns failed files to pending without losing read ranges or starting a job", async () => {
    const { executeCourseTool: call } = await import("@/lib/course-automation");
    const { id: courseId } = await makeCourse("AI101");
    const files = ["slides.pdf", "notes.pdf"].map((path, i) => newEntity<"source", SourceData>("source", courseId, "", {
      name: path, path, class: "readable", origin: "folder", fingerprint: "fp" + i, size: 100,
      modifiedAt: 1, state: "failed", error: "Usage limit", addedAt: 1, seenAt: 1,
      processed: i ? { fingerprint: "fp1", at: 1, parts: ["1-4"] } : undefined,
    }));
    await putEntities(files);
    const reset = (file: string, fingerprint: string) => call("mark_source", { courseId, file, fingerprint, processed: false });
    await expect(reset(files[0].id, "old")).rejects.toThrow("changed");
    for (const f of files) await reset(f.id, f.data.fingerprint);
    const result = await courseSources(courseId);
    expect(result.map(f => [f.data.path, f.data.state, f.data.error, f.data.processed?.parts])).toEqual([
      ["notes.pdf", "changed", undefined, ["1-4"]], ["slides.pdf", "new", undefined, undefined],
    ]);
    expect(posted).toHaveLength(0);
  });

  it("estimates with the course fallback even when the preset saved a retired model", async () => {
    const { executeCourseTool: call } = await import("@/lib/course-automation");
    const { id: courseId } = await makeCourse("AI101");
    const keys = courseKeys(courseId);
    writeValue(keys.processing, { selected: "moderate", overrides: { moderate: {
      fallbacks: [{ agent: "claude", options: { model: "retired" } }],
    } } });
    writeValue(keys.models, { base: {}, roles: {}, fallbacks: [{ model: "codex:work:backup" }], escalate: true });
    const estimate = await call("estimate_cost", { courseId }) as { presets: { id: string }[] };
    expect(estimate.presets.find(p => p.id === "moderate")).toMatchObject({
      fallbacks: [{ account: "work", model: "backup" }],
    });
    expect(posted).toHaveLength(0);
  });

  it("scans, approves topics, freezes file versions, approves a reading plan and verifies publication", async () => {
    const { executeCourseTool: call } = await import("@/lib/course-automation");
    const { courseId } = await call("create_course", { code: "AI101", name: "Trees" }) as { courseId: string };
    await expect(call("create_course", { code: "ai101" })).rejects.toThrow("exists");
    expect(await call("list_courses", {})).toMatchObject([{ courseId, topics: 0 }]);
    const run = async (name: string, more = {}) => (await call(name, { courseId, ...more }) as { jobId: string }).jobId;
    await run("configure_processing", { workflow: { mode: "assisted" }, scope: { autoAssign: false }, policy: { maxCalls: 20 } });
    const scan = await run("scan_sources");
    const path = "Week 1/notes.md", fingerprint = "a".repeat(64);
    server.set(scan, { ...server.get(scan)!, status: "done", output: JSON.stringify({
      version: 1, course: "AI101", folder: "AI101", found: true, skipped: [], scannedAt: Date.now(),
      files: [{ path, sha256: fingerprint, class: "readable", size: 900, mtime: 1 }],
    }) });
    await pollCourseJobs();
    const [file] = await courseSources(courseId);
    expect(await call("list_sources", { courseId })).toMatchObject([{ id: file.id, fingerprint }]);
    const concepts = [{ id: "C1", label: "Trees", week: 1 }];
    const jobId = await run("propose_topics");
    finish(jobId, proposal(concepts));
    await pollCourseJobs();
    expect(await call("get_course", { courseId, view: "proposals" })).toMatchObject({ topics: { jobId, concepts } });
    await expect(run("approve_topics", { jobId: "stale", decision: "approve" })).rejects.toThrow("changed");
    await run("approve_topics", { jobId, decision: "approve" });
    await expect(run("process_files", { files: [{ id: file.id, fingerprint: "old" }] })).rejects.toThrow("changed");
    const plan = await run("process_files", { files: [{ id: file.id, fingerprint }] });
    expect(posted.at(-1)?.pipeline?.step).toBe("plan");
    const sourcePlan = { strategy: "Definitions", criteria: ["Examples"], files: [
      { id: file.id, path, fingerprint, week: 1, use: "read" as const, reason: "primary" },
    ] };
    finish(plan, { ...proposal([]), proposal: undefined, step: "plan", sourcePlan });
    await pollCourseJobs();
    const process = await run("review_reading_plan", { jobId: plan, decision: "approve" });
    expect(posted.at(-1)?.pipeline).toMatchObject({ step: "process", planning: { approved: sourcePlan } });
    finish(process, { ...proposal([]), proposal: undefined, step: "process", sourcePlan,
      processed: [{ id: file.id, fingerprint, units: 1, dropped: 0, events: 0 }],
      pages: [{ doc: "AI101/w01/reference", week: 1, kind: "reference", title: "Trees", solutions: {},
        html: '<section data-concept="C1"><p>Each tree has a root.</p></section>' }],
    });
    await pollCourseJobs();
    expect(await call("verify_results", { courseId })).toMatchObject({
      weeks: [{ week: 1, lesson: expect.any(String), missingLessonSections: [] }], active: [], pending: { count: 0 },
    });
  });

  it("only applies the exact review the agent previewed", async () => {
    const { webcrypto } = await import("node:crypto");
    vi.stubGlobal("crypto", webcrypto);
    const { executeCourseTool: call } = await import("@/lib/course-automation");
    const { id: courseId } = await makeCourse("AI101");
    const jobId = "review1";
    await queueReview(courseId, { jobId, result: { ...proposal([]), step: "pages", pages: [
      { doc: "AI101/w01/overview", week: 1, kind: "overview", title: "Trees", solutions: {}, html: '<section data-concept="C1"><p>Root</p></section>' },
    ] } });
    const args = { courseId, jobId };
    const { signature } = await call("preview_changes", args) as { signature: string };
    await expect(call("apply_changes", { ...args, decision: "apply", signature: "stale" })).rejects.toThrow("Preview");
    expect(await courseNotebooks(courseId)).toHaveLength(0);
    await call("apply_changes", { ...args, decision: "apply", signature });
    expect(await courseNotebooks(courseId)).toHaveLength(1);
    await expect(call("preview_changes", args)).rejects.toThrow("no longer");
  });
});
