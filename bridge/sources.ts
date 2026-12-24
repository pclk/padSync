// Update sources (docs/developer/10-courses-and-pipeline.md): a course's material sits in a folder on this Mac,
// <root>/<CODE>/ (default ~/padSync/Courses/CS1231S/). A `sources` job asks for a scan: every
// file's path, size, time and SHA-256, and which of the five classes it is. padSync compares the
// scan with what it knew and marks each source new, changed or deleted. No agent runs and nothing
// leaves the Mac but this list. Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { CanvasReport } from "./canvas.ts";
import type { PanoptoReport } from "./panopto.ts";

export interface SourcesConfig {
  /** The folder holding one folder per course (default ~/padSync/Courses). */
  root?: string;
  /** A week's concepts written side by side (bridge/compose.ts writeWeek): default 2, at most 4. */
  writers?: number;
  /** Independent file workers. Default 2, range 1–3. */
  readers?: number;
}

export type SourceClass = "video" | "readable" | "interactive" | "problem" | "admin";

export interface ScannedFile {
  /** Relative to the course folder, with "/" between folders. */
  path: string;
  size: number;
  /** Last modified (ms). */
  mtime: number;
  sha256: string;
  class: SourceClass;
}

/** What a sources job returns as its output (JSON). src/lib/sources.ts reads it. */
export interface ScanReport {
  version: 1;
  course: string;
  /** The course folder, as the Mac sees it (shown so you know where to put files). */
  folder: string;
  /** False when the course folder doesn't exist yet: nothing was found, nothing is deleted. */
  found: boolean;
  files: ScannedFile[];
  /** Files skipped, with why (too many, unreadable); at most MAX_SKIPPED lines, then a count. */
  skipped: string[];
  scannedAt: number;
  /**
   * Whether every file in the folder is in `files`. When it isn't, padSync only marks files
   * deleted where the scan did look: never under `unreadableDirs`, never `unreadableFiles`, and
   * nowhere when `truncated`. Absent from bridges before these fields: complete.
   */
  complete?: boolean;
  /** MAX_FILES was reached: the files past it weren't listed, wherever they are. */
  truncated?: boolean;
  /** Folders that couldn't be listed, relative to the course ("" is the course folder itself). */
  unreadableDirs?: string[];
  /** Files found but not read (lstat or hashing failed), relative to the course. */
  unreadableFiles?: string[];
  /** What came down from Canvas first, when the course is linked to one (bridge/canvas.ts). */
  canvas?: CanvasReport;
  /** Recordings that came down from Panopto first (bridge/panopto.ts). */
  panopto?: PanoptoReport;
}

export const defaultSourcesRoot = () => join(homedir(), "padSync", "Courses");
const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

/** At most this many files a course (the scan goes back as a job's file, scan.json). */
export const MAX_FILES = 1000;
/** Skipped lines kept in a report; past this only how many more. */
export const MAX_SKIPPED = 50;

const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|m4a|mp3|wav|aac)$/i;
const INTERACTIVE = /\.(ipynb|py|m|sh|bash|java|c|cc|cpp|h|hs|js|ts|r|rmd|sql|scala|go|rs|zip)$/i;
// Folder or file names; the first that matches wins, checked admin first (a "Midterm rubric" is admin).
const ADMIN = /(syllabus|admin|announcement|schedule|timetable|rubric|scope|outline|handbook|module.?info|grading|calendar)/i;
const PROBLEM = /(tut(orial)?s?\b|tut\d|\blabs?\b|lab\d|problem|pset|assignment|homework|\bhw\d*|past.?year|\bpyp\b|exam|midterm|final|quiz|practice|exercise|worksheet)/i;

/** Which class a file is, from its extension and the names of the folders it is in. */
export function classify(path: string): SourceClass {
  if (VIDEO.test(path)) return "video";
  if (ADMIN.test(path)) return "admin";
  if (PROBLEM.test(path)) return "problem";
  if (INTERACTIVE.test(path)) return "interactive";
  return "readable";
}

const PARTIAL = /\.(part|ytdl)$|\.part-Frag\d+$|\.temp\.\w+$/i;

/** A course code is one folder name: letters, digits, space, . _ - (no separators, no leading dot). */
export const COURSE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("error", reject).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex")));
  });
}

/**
 * Scans <root>/<course>/. Hidden files and folders (".", like .DS_Store) and symlinks are skipped,
 * so a link can't pull in files from elsewhere on the Mac.
 */
export async function scanCourse(course: string, cfg: SourcesConfig = {}, now = Date.now()): Promise<ScanReport> {
  if (!COURSE_RE.test(course)) throw new Error(`"${course}" isn't a course folder name (letters, digits, space, . _ -).`);
  const root = expand(cfg.root ?? defaultSourcesRoot());
  const folder = join(root, course);
  const report: ScanReport = { version: 1, course, folder, found: false, files: [], skipped: [], scannedAt: now };
  let base: string;
  try {
    base = await realpath(folder);
    if (!(await lstat(base)).isDirectory()) return report;
  } catch {
    return report;
  }
  report.found = true;
  const unreadableDirs: string[] = [], unreadableFiles: string[] = [];
  let truncated = false, overflow = 0;
  const skip = (line: string) => {
    if (report.skipped.length < MAX_SKIPPED) report.skipped.push(line);
    else overflow++;
  };
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // A folder the scan can't see into: what's in it is unknown, not gone.
      const rel = relative(base, dir).split(sep).join("/");
      unreadableDirs.push(rel);
      skip(`${rel || "."}/ (${(err as Error).message})`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      // Hidden files, and downloads still in progress (yt-dlp's .part files).
      if (e.name.startsWith(".") || PARTIAL.test(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const path = relative(base, full).split(sep).join("/");
        if (report.files.length >= MAX_FILES) {
          truncated = true;
          skip(`${path} (over ${MAX_FILES} files)`);
          continue;
        }
        try {
          const st = await lstat(full);
          report.files.push({ path, size: st.size, mtime: Math.round(st.mtimeMs), sha256: await sha256(full), class: classify(path) });
        } catch (err) {
          unreadableFiles.push(path);
          skip(`${path} (${(err as Error).message})`);
        }
      }
    }
  };
  await walk(base);
  if (overflow) report.skipped.push(`and ${overflow} more`);
  report.complete = !truncated && !unreadableDirs.length && !unreadableFiles.length;
  if (truncated) report.truncated = true;
  if (unreadableDirs.length) report.unreadableDirs = unreadableDirs;
  if (unreadableFiles.length) report.unreadableFiles = unreadableFiles;
  return report;
}

/** What a job may send back as files (worker/src/api/jobs.ts MAX_RESULT_BYTES). */
export const MAX_SCAN_BYTES = 2_000_000;

/**
 * A finished sources job's update. The whole report goes as scan.json, a job file, which the
 * Worker keeps whole; the output (cut at maxOutput by BridgeApi.update) is the JSON only when it
 * fits, for padSync from before scan.json, and otherwise one line. A report too big even for a
 * file fails the job: a "done" scan that can't be read would look like a broken course.
 */
export function scanUpdate(report: ScanReport, maxOutput: number) {
  const json = JSON.stringify(report);
  // Sent as a JSON string: its escaped UTF-8 length (src/lib/bundle.ts fileBytes).
  if (Buffer.byteLength(JSON.stringify(json)) > MAX_SCAN_BYTES)
    throw new Error(`The scan of ${report.course} is too big to send back (${report.files.length} files with long names). Split the course's folder or shorten its folder names.`);
  const line = `${report.found ? `${report.files.length} file(s)` : `no folder at ${report.folder}`}${report.complete === false ? ", partial scan" : ""}: see scan.json`;
  return { status: "done" as const, output: json.length <= maxOutput ? json : line, files: [{ path: "scan.json", mime: "application/json", text: json }] };
}

/** The course a sources job asks about: its question is `{ "course": "CS1231S" }`. */
export function jobCourse(question: string): string {
  let course: unknown;
  try {
    course = (JSON.parse(question) as { course?: unknown }).course;
  } catch {
    throw new Error("A sources job's question must be JSON with a course.");
  }
  if (typeof course !== "string" || !COURSE_RE.test(course)) throw new Error("A sources job needs a course folder name.");
  return course;
}
