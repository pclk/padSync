// File rules shared by the bridge scan and the Mac’s in-progress course imports.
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

/** At most this many files a course (the scan goes back as a job's file, scan.json). */
export const MAX_FILES = 1000;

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

export const sourceName = (name: string) => !!name && !name.startsWith(".") && !PARTIAL.test(name);
