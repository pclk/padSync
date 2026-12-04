import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pullCanvas } from "../bridge/canvas";
import { pullPanopto, type YtDlp } from "../bridge/panopto";
import { scanCourse } from "../bridge/sources";
import { downloadSummary, reconcile, type ScanReport } from "@/lib/sources";
import type { SourceEntity } from "@/lib/types";

// FT-010, offline fixtures: Canvas and Panopto failing the way they do when a sign-in expires or the
// service is down. Each must say what to do, and nothing already indexed may be marked deleted
// (PS-031): a failed download never removes local files, and the scan that follows still sees them.

let root: string;
const COURSE = "CS1231S";
const folder = () => join(root, COURSE);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ft010-"));
  // What earlier pulls left: two Canvas files and a recording, with their state.
  mkdirSync(join(folder(), "Canvas", "Week 1"), { recursive: true });
  mkdirSync(join(folder(), "Recordings"), { recursive: true });
  mkdirSync(join(folder(), ".padsync"), { recursive: true });
  writeFileSync(join(folder(), "Canvas", "Week 1", "Lecture 1.pdf"), "%PDF-1.4 lecture one");
  writeFileSync(join(folder(), "Canvas", "Week 1", "Tutorial 1.pdf"), "%PDF-1.4 tutorial one");
  writeFileSync(join(folder(), "Recordings", "Lecture 1.mp4"), "mp4 bytes");
  writeFileSync(join(folder(), ".padsync", "canvas.json"), JSON.stringify({ files: { 1: { path: "Canvas/Week 1/Lecture 1.pdf", updated_at: "2026-01-01", size: 20 } }, announcements: {} }));
  writeFileSync(join(folder(), ".padsync", "panopto.json"), JSON.stringify({ sessions: { s1: { path: "Recordings/Lecture 1.mp4" } } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The source rows the first, complete scan made: what must survive a failed pull. */
async function indexed(): Promise<{ rows: SourceEntity[]; scan: ScanReport }> {
  const scan = (await scanCourse(COURSE, { root })) as ScanReport;
  return { rows: reconcile("course-1", [], scan).rows as SourceEntity[], scan };
}

const canvasCfg = { base: "https://canvas.example.edu", token: "t0ken", courses: { [COURSE]: 4242 } };
const respond = (status: number) => (async () => new Response(JSON.stringify({ errors: [{ message: "x" }] }), { status })) as unknown as typeof fetch;

async function afterFailure(report: ScanReport["canvas"] | ScanReport["panopto"], which: "canvas" | "panopto") {
  const { rows } = await indexed();
  const files = readdirSync(join(folder(), "Canvas", "Week 1")).length + readdirSync(join(folder(), "Recordings")).length;
  const rescan = { ...(await scanCourse(COURSE, { root })), [which]: report } as ScanReport;
  const result = reconcile("course-1", rows, rescan);
  return { files, deleted: result.deleted, shown: downloadSummary(rescan) };
}

describe("course services failing (offline fixtures)", () => {
  it("an expired Canvas token says to make a new one and deletes nothing", async () => {
    const report = await pullCanvas(canvasCfg, COURSE, folder(), { fetch: respond(401) });
    expect(report.downloaded).toEqual([]);
    expect(report.errors[0]).toMatch(/Canvas refused the token \(expired\?\): make a new one/);
    const { files, deleted, shown } = await afterFailure(report, "canvas");
    expect(files).toBe(3);
    expect(deleted).toEqual([]);
    expect(shown.errors.join(" ")).toMatch(/Canvas: .*expired/);
  });

  it("Canvas down (503) is a visible error, not an empty course", async () => {
    const report = await pullCanvas(canvasCfg, COURSE, folder(), { fetch: respond(503) });
    expect(report.errors.some((e) => /HTTP 503/.test(e))).toBe(true);
    expect((await afterFailure(report, "canvas")).deleted).toEqual([]);
  });

  it("Canvas unreachable (network error) is a visible error and deletes nothing", async () => {
    const down = (async () => { throw new TypeError("fetch failed: ECONNREFUSED"); }) as unknown as typeof fetch;
    const report = await pullCanvas(canvasCfg, COURSE, folder(), { fetch: down });
    expect(report.errors.join(" ")).toMatch(/ECONNREFUSED/);
    expect((await afterFailure(report, "canvas")).deleted).toEqual([]);
  });

  const panoptoCfg = { browser: "chrome", courses: { [COURSE]: ["https://nus.panopto.com/Panopto/Pages/Sessions/List.aspx#folderID=abc"] } };

  it("expired Panopto cookies say to sign in again and delete nothing", async () => {
    const run: YtDlp = async () => ({ code: 1, stdout: "", stderr: "ERROR: [Panopto] abc: This video is only available for registered users. Use --cookies" });
    const report = await pullPanopto(panoptoCfg, COURSE, folder(), { run });
    expect(report.errors[0]).toMatch(/Panopto wants you signed in: sign in to Panopto in chrome/);
    const { files, deleted } = await afterFailure(report, "panopto");
    expect(files).toBe(3);
    expect(deleted).toEqual([]);
  });

  it("a Panopto folder listing refused with HTTP 500 is a sign-in problem, not an empty folder", async () => {
    const run: YtDlp = async () => ({ code: 0, stdout: JSON.stringify({ entries: [] }), stderr: "WARNING: [Panopto] abc: Unable to download JSON metadata: HTTP Error 500: Internal Server Error" });
    const report = await pullPanopto(panoptoCfg, COURSE, folder(), { run });
    expect(report.listed).toBe(0);
    expect(report.errors[0]).toMatch(/Panopto wants you signed in/);
    expect((await afterFailure(report, "panopto")).deleted).toEqual([]);
  });
});
