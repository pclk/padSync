import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classify, jobCourse, MAX_FILES, MAX_SCAN_BYTES, MAX_SKIPPED, scanCourse, scanUpdate, type ScanReport } from "../bridge/sources.ts";
import { MAX_OUTPUT } from "../bridge/lib.ts";
import { fileBytes } from "../src/lib/bundle.ts";
import { parseScanJob } from "../src/lib/sources.ts";

// Update sources on the Mac (bridge/sources.ts): what a scan of a course folder reports.

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "padsync-sources-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("classify", () => {
  it.each([
    ["Week 5/L09 Recording.mp4", "video"],
    ["Week 5/L09 notes.pdf", "readable"],
    ["Admin/Syllabus 2026.pdf", "admin"],
    ["Midterm rubric.pdf", "admin"],
    ["Tutorials/T5.pdf", "problem"],
    ["Past year/AY24 final.pdf", "problem"],
    ["Labs/lab3.ipynb", "problem"],
    ["code/heap.py", "interactive"],
    ["Readings/Epp ch8.pdf", "readable"],
  ])("%s is %s", (path, cls) => expect(classify(path)).toBe(cls));
});

describe("scanCourse", () => {
  it("lists every file with its fingerprint, skipping hidden files and links", async () => {
    const course = join(root, "CS1231S");
    await mkdir(join(course, "Week 5"), { recursive: true });
    await mkdir(join(course, ".cache"));
    await writeFile(join(course, "Week 5", "L09 notes.pdf"), "pdf bytes");
    await writeFile(join(course, "Syllabus.pdf"), "syllabus");
    await writeFile(join(course, ".DS_Store"), "x");
    await writeFile(join(course, ".cache", "x.pdf"), "x");
    await writeFile(join(root, "outside.pdf"), "secret");
    await symlink(join(root, "outside.pdf"), join(course, "link.pdf"));
    // A recording still downloading.
    await writeFile(join(course, "L10.mp4.part"), "half");
    await writeFile(join(course, "L10.mp4.part-Frag12"), "frag");
    const r = await scanCourse("CS1231S", { root }, 42);
    expect(r).toMatchObject({ version: 1, course: "CS1231S", found: true, scannedAt: 42, skipped: [] });
    expect(r.files.map((f) => [f.path, f.class, f.size])).toEqual([
      ["Syllabus.pdf", "admin", 8],
      ["Week 5/L09 notes.pdf", "readable", 9],
    ]);
    expect(r.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.files[0].sha256).not.toBe(r.files[1].sha256);
  });

  it("reports a missing course folder as not found, with where it should be", async () => {
    const r = await scanCourse("CS2040S", { root });
    expect(r).toMatchObject({ found: false, files: [], folder: join(root, "CS2040S") });
  });

  it("refuses course names that would leave the courses folder", async () => {
    await expect(scanCourse("../etc", { root })).rejects.toThrow(/course folder name/);
    expect(() => jobCourse(JSON.stringify({ course: "a/b" }))).toThrow();
    expect(() => jobCourse("not json")).toThrow(/JSON/);
    expect(jobCourse(JSON.stringify({ course: "CS1231S" }))).toBe("CS1231S");
  });

  it("stops at MAX_FILES and says what it skipped", async () => {
    const course = join(root, "BIG");
    await mkdir(course);
    await Promise.all(Array.from({ length: MAX_FILES + 2 }, (_, i) => writeFile(join(course, `f${String(i).padStart(5, "0")}.txt`), String(i))));
    const r = await scanCourse("BIG", { root });
    expect(r.files).toHaveLength(MAX_FILES);
    expect(r.skipped).toHaveLength(2);
    expect(r).toMatchObject({ complete: false, truncated: true });
  });

  it("keeps the skipped list short however many files are past the limit", async () => {
    const course = join(root, "HUGE");
    await mkdir(course);
    await Promise.all(Array.from({ length: MAX_FILES + 120 }, (_, i) => writeFile(join(course, `f${String(i).padStart(5, "0")}.txt`), "")));
    const r = await scanCourse("HUGE", { root });
    expect(r.skipped).toHaveLength(MAX_SKIPPED + 1);
    expect(r.skipped.at(-1)).toBe(`and ${120 - MAX_SKIPPED} more`);
  });

  it("says which folders and files it couldn't read, and that the scan is partial (PS-031)", async () => {
    if (process.getuid?.() === 0) return; // root reads everything
    const course = join(root, "LOCK");
    await mkdir(join(course, "lectures/week5"), { recursive: true });
    await mkdir(join(course, "tutorials"), { recursive: true });
    await writeFile(join(course, "lectures/week5/L9.pdf"), "x");
    await writeFile(join(course, "tutorials/T1.pdf"), "x");
    await writeFile(join(course, "tutorials/locked.pdf"), "x");
    await chmod(join(course, "lectures/week5"), 0o000);
    await chmod(join(course, "tutorials/locked.pdf"), 0o000);
    try {
      const r = await scanCourse("LOCK", { root });
      expect(r.files.map((f) => f.path)).toEqual(["tutorials/T1.pdf"]);
      expect(r).toMatchObject({ complete: false, unreadableDirs: ["lectures/week5"], unreadableFiles: ["tutorials/locked.pdf"] });
      expect(r.truncated).toBeUndefined();
      expect(r.skipped.some((s) => s.startsWith("lectures/week5/ ("))).toBe(true);
      expect(r.skipped.some((s) => s.startsWith("tutorials/locked.pdf ("))).toBe(true);
    } finally {
      await chmod(join(course, "lectures/week5"), 0o755);
      await chmod(join(course, "tutorials/locked.pdf"), 0o644);
    }
    expect((await scanCourse("LOCK", { root })).complete).toBe(true);
  });
});

describe("sending a scan back (PS-032)", () => {
  const big = (n: number, pathLength: number): ScanReport => ({
    version: 1, course: "CS1231S", folder: "/x", found: true, skipped: [], scannedAt: 1, complete: true,
    files: Array.from({ length: n }, (_, i) => ({ path: `${"Very long lecture folder name/".repeat(Math.ceil(pathLength / 30)).slice(0, pathLength)}/file ${i}.pdf`, size: 1234567, mtime: 1_700_000_000_000, sha256: "a".repeat(64), class: "readable" as const })),
  });

  it("sends a 1,000-file report whole as scan.json, with a line as the output", () => {
    const report = big(MAX_FILES, 160);
    const u = scanUpdate(report, MAX_OUTPUT);
    expect(JSON.stringify(report).length).toBeGreaterThan(MAX_OUTPUT);
    expect(u.status).toBe("done");
    expect(u.output).toBe("1000 file(s): see scan.json");
    // Within what the Worker takes back from a job (worker/src/api/jobs.ts MAX_RESULT_BYTES, 2 MB).
    expect(fileBytes(u.files[0])).toBeLessThanOrEqual(MAX_SCAN_BYTES);
    const back = parseScanJob({ output: u.output, resultFiles: u.files });
    expect(back?.files).toHaveLength(MAX_FILES);
    expect(back?.files[999].path).toBe(report.files[999].path);
  });

  it("keeps the JSON in the output too when it fits, for older padSync", () => {
    const u = scanUpdate(big(3, 10), MAX_OUTPUT);
    expect(JSON.parse(u.output).files).toHaveLength(3);
    // An older bridge's report, in the output only, still reads.
    expect(parseScanJob({ output: u.output })?.files).toHaveLength(3);
  });

  it("fails the job rather than send a report too big to arrive", () => {
    expect(MAX_SCAN_BYTES).toBe(2_000_000);
    expect(() => scanUpdate(big(MAX_FILES, 2000), MAX_OUTPUT)).toThrow(/too big to send back/);
  });
});
