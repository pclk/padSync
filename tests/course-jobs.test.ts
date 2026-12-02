// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { cancelCourseJob, courseKeys, pollCourseJobs, startPipeline, startScan } from "@/lib/course-jobs";
import type { PipelineResult } from "@/lib/pipeline";
import { createFolder, putEntities } from "@/lib/store";
import type { FolderEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Course jobs (src/lib/course-jobs.ts): started from one screen, applied wherever you are, several
// courses at once, each result applied once.

type ServerJob = { status: string; output: string; error: string | null; createdAt: string; resultFiles?: { path: string; text: string }[] };
let server: Map<string, ServerJob>;
let posted: { kind: string; notebookId: string }[];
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
const inFlight = () => (stored("padsync.courseJobs") ?? []) as { id: string; courseId: string }[];

beforeEach(async () => {
  await db.entities.clear();
  localStorage.clear();
  server = new Map();
  posted = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/jobs" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      const id = `job${++n}`;
      posted.push({ kind: body.kind, notebookId: body.notebookId });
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
  it("proposes two courses' concepts at once and applies each when it's done", async () => {
    const a = await makeCourse("CS2040S");
    const b = await makeCourse("MA1521");
    const ja = await startPipeline(a, "concepts");
    const jb = await startPipeline(b, "concepts");
    expect(posted).toEqual([{ kind: "pipeline", notebookId: a.id }, { kind: "pipeline", notebookId: b.id }]);
    expect(inFlight().map((j) => j.id)).toEqual([ja, jb]);

    // B finishes first: its proposal is kept for review, A goes on.
    finish(jb, proposal([{ id: "C1", label: "Limits" }]));
    await pollCourseJobs();
    expect(stored(courseKeys(b.id).proposal)).toMatchObject({ jobId: jb, result: { proposal: { added: ["C1"] } } });
    expect(stored(courseKeys(a.id).proposal)).toBeNull();
    expect(inFlight().map((j) => j.id)).toEqual([ja]);

    finish(ja, proposal([{ id: "C1", label: "Arrays" }, { id: "C2", label: "Sorting" }]));
    await pollCourseJobs();
    expect(stored(courseKeys(a.id).proposal).result.proposal.added).toEqual(["C1", "C2"]);
    expect(inFlight()).toEqual([]);
  });

  it("applies a processed result once, however many polls see it finish", async () => {
    const a = await makeCourse("CS2040S");
    const id = await startPipeline(a, "process");
    finish(id, { ...proposal([]), step: "process", proposal: undefined, deferredWeeks: [3] });
    await Promise.all([pollCourseJobs(), pollCourseJobs(), pollCourseJobs()]);
    const course = (await db.entities.get(a.id)) as FolderEntity;
    expect(course.data.course?.applied).toEqual([id]);
    expect(await db.events.where("notebookId").equals(a.id).filter((e) => e.type === "pipeline_apply").count()).toBe(1);
    expect(stored(courseKeys(a.id).deferred)).toEqual([3]);
  });

  it("keeps a failure's reason for the course's Sources page", async () => {
    const a = await makeCourse("CS2040S");
    const id = await startScan(a.id, "CS2040S");
    server.set(id, { ...server.get(id)!, status: "error", error: "No such folder" });
    await pollCourseJobs();
    expect(stored(courseKeys(a.id).notes)).toBe("Update sources failed: No such folder");
    expect(inFlight()).toEqual([]);
  });

  it("forgets a cancelled job", async () => {
    const a = await makeCourse("CS2040S");
    const id = await startPipeline(a, "concepts");
    await cancelCourseJob(id);
    expect(inFlight()).toEqual([]);
    expect(server.get(id)?.status).toBe("cancelled");
  });
});
