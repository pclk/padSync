// A processed recording → the Lectern library (plan §5.1 "Load into Lectern", docs/developer/10-courses-and-pipeline.md).
// Once the pipeline has transcribed a course recording and filed its clips under concepts, the
// recording goes into <library>/<COURSE>/ so padSync's Lecture tab (and Lectern itself) can play it,
// with the transcript as subtitles and one chapter per concept clip. The page's lecture quotes
// link to it (/watch/<COURSE>/<id>?t=…).
//
// The lecture-exam-prep skill makes the curated version (cuts, pauses, worked examples): a
// recording the skill already put in the module (same length) is not added again; the links go to
// the skill's version. Only sources whose id starts with "ps-" are ever written here.
// Erasable TypeScript only (see lib.ts).

import { spawn } from "node:child_process";
import { copyFile, link, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

type Word = [number, number, string];

export interface ClipUnit {
  kind: "passage" | "problem" | "exercise" | "figure";
  concepts: string[];
  title?: string;
  t?: number;
  tEnd?: number;
}

interface SourceSummary {
  id: string;
  module: string;
  title: string;
  label: string;
  kind: string;
  order: number;
  duration: number;
  factor: number;
  wordCount: number;
  chapterCount: number;
  exampleCount: number;
  condensedMinutes: number;
  indexed: boolean;
}

interface Module {
  code: string;
  title: string;
  sources: SourceSummary[];
  packs: { file: string; title: string }[];
}

const SAFE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** The Lectern id of a pipeline recording: from its content, so a re-download keeps it. */
export const lecternId = (fingerprint: string) => `ps-${fingerprint.slice(0, 12)}`;

/** The recording's length in seconds (ffprobe), or null. */
export function probeDuration(file: string, bin = "ffprobe"): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => resolve(null));
    child.on("close", () => {
      const n = Number(out.trim());
      resolve(Number.isFinite(n) && n > 0 ? n : null);
    });
  });
}

async function writeJson(file: string, v: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(v));
  await rename(tmp, file);
}

/** The recording in the library's media folder: a hard link (no copy), else a symlink, else a copy. */
async function placeMedia(from: string, to: string) {
  await mkdir(dirname(to), { recursive: true });
  await rm(to, { force: true });
  try {
    await link(from, to);
  } catch {
    try {
      await symlink(from, to);
    } catch {
      await copyFile(from, to);
    }
  }
}

/**
 * Adds (or refreshes) one recording. Returns where it plays: the pipeline's own source, or the
 * skill's source for the same recording.
 */
export async function exportRecording(o: {
  library: string;
  course: string;
  file: string;
  fingerprint: string;
  title: string;
  words: Word[];
  units: ClipUnit[];
  labels: Map<string, string>;
  duration?: number | null;
}): Promise<{ module: string; id: string; existing: boolean }> {
  if (!SAFE.test(o.course)) throw new Error(`"${o.course}" can't be a Lectern module name (letters, digits, . _ - only)`);
  const dir = join(o.library, o.course);
  const modPath = join(dir, "module.json");
  const mod: Module = await readFile(modPath, "utf8").then((t) => {
    const m = JSON.parse(t) as Partial<Module>;
    return { code: m.code ?? o.course, title: m.title ?? o.course, sources: m.sources ?? [], packs: m.packs ?? [] };
  }, () => ({ code: o.course, title: o.course, sources: [], packs: [] }));
  const id = lecternId(o.fingerprint);
  const duration = o.duration ?? o.words.at(-1)?.[1] ?? 0;
  // The skill's curated copy of the same recording: same length to within two seconds.
  const curated = mod.sources.find((s) => !s.id.startsWith("ps-") && duration > 0 && Math.abs(s.duration - duration) < 2);
  if (curated) return { module: mod.code, id: curated.id, existing: true };

  // One chapter per concept clip, in time order; a later clip of the concept already started is merged.
  const chapters: { start: number; title: string }[] = [];
  const examples: { id: string; label: string; ref: string | null; kind: string; start: number; end: number }[] = [];
  for (const u of [...o.units].filter((u) => u.t !== undefined && u.kind !== "figure").sort((a, b) => a.t! - b.t!)) {
    const c = u.concepts[0];
    const title = `${c} ${o.labels.get(c) ?? ""}`.trim() + (u.title ? ` · ${u.title}` : "");
    if (u.kind === "passage") {
      if (chapters.at(-1)?.title.startsWith(`${c} `)) continue;
      chapters.push({ start: Math.floor(u.t!), title });
    } else examples.push({ id: `x${examples.length + 1}`, label: u.title ?? "Worked example", ref: u.title ?? null, kind: "lecture", start: Math.floor(u.t!), end: Math.ceil(u.tEnd ?? u.t! + 60) });
  }
  const label = o.title.replace(/\.[^.]+$/, "");
  const summary: SourceSummary = {
    id, module: mod.code, title: label, label: label.slice(0, 12), kind: "lecture",
    order: mod.sources.find((s) => s.id === id)?.order ?? Math.max(-1, ...mod.sources.map((s) => s.order)) + 1,
    duration, factor: 1, wordCount: o.words.length, chapterCount: chapters.length, exampleCount: examples.length,
    condensedMinutes: Math.round((duration / 60) * 10) / 10, indexed: true,
  };
  await placeMedia(o.file, join(dir, "media", `${id}.mp4`));
  await writeJson(join(dir, "sources", `${id}.json`), { ...summary, words: o.words, cuts: [], pauses: [], chapters, examples });
  // Re-read just before writing: the skill may have written the module meanwhile.
  const now = await readFile(modPath, "utf8").then((t) => JSON.parse(t) as Module, () => mod);
  const sources = [...(now.sources ?? []).filter((s) => s.id !== id), summary].sort((a, b) => a.order - b.order);
  await writeJson(modPath, { ...now, code: now.code ?? mod.code, title: now.title ?? mod.title, packs: now.packs ?? [], sources });
  return { module: mod.code, id, existing: false };
}
