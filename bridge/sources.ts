// Update sources (docs/sources.md): a course's material sits in a folder on this Mac,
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
  /** Files skipped, with why (too many, unreadable). */
  skipped: string[];
  scannedAt: number;
  /** What came down from Canvas first, when the course is linked to one (bridge/canvas.ts). */
  canvas?: CanvasReport;
  /** Recordings that came down from Panopto first (bridge/panopto.ts). */
  panopto?: PanoptoReport;
}

export const defaultSourcesRoot = () => join(homedir(), "padSync", "Courses");
const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

/** At most this many files a course: a scan is one job output (200 KB in the Worker). */
export const MAX_FILES = 1000;

const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|m4a|mp3|wav|aac)$/i;
const INTERACTIVE = /\.(ipynb|py|java|c|cc|cpp|h|hs|js|ts|r|rmd|sql|scala|go|rs|zip)$/i;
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
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      // Hidden files, and downloads still in progress (yt-dlp's .part files).
      if (e.name.startsWith(".") || PARTIAL.test(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const path = relative(base, full).split(sep).join("/");
        if (report.files.length >= MAX_FILES) {
          report.skipped.push(`${path} (over ${MAX_FILES} files)`);
          continue;
        }
        try {
          const st = await lstat(full);
          report.files.push({ path, size: st.size, mtime: Math.round(st.mtimeMs), sha256: await sha256(full), class: classify(path) });
        } catch (err) {
          report.skipped.push(`${path} (${(err as Error).message})`);
        }
      }
    }
  };
  await walk(base);
  return report;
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
