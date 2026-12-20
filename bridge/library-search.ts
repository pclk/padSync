import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { COURSE_RE } from "./sources.ts";
import type { Unit } from "./pipeline.ts";

type Hit = { fingerprint?: string; course: string; source: string; excerpt: string; score: number; page?: number; seconds?: number };

// Only walk actual directories. Resolve again at read time, and never follow the final link.
async function read(path: string, limit: number) {
  if (await realpath(path) !== path) return "";
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    return st.isFile() && st.size <= limit && st.nlink === 1 ? await file.readFile("utf8") : "";
  } finally { await file.close(); }
}

export async function searchLibrary(root: string, query: string, signal: AbortSignal) {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu))].slice(0, 8);
  if (!terms.length || query.length > 200) throw new Error("Use a short search phrase.");
  const base = await realpath(root);
  const hits: Hit[] = [];
  let remaining = 6000;
  for (const entry of await readdir(base, { withFileTypes: true })) {
    const course = entry.name;
    if (!entry.isDirectory() || !COURSE_RE.test(course)) continue;
    const folder = join(base, course);
    const add = (source: string, text: string, page?: number, seconds?: number, fingerprint?: string) => {
      const lower = text.toLowerCase();
      const indexes = terms.map((term) => lower.indexOf(term)).filter((i) => i >= 0);
      if (!indexes.length) return;
      const phrase = lower.indexOf(query.toLowerCase());
      const score = indexes.length + (phrase >= 0 ? 3 : 0);
      const start = Math.max(0, (phrase >= 0 ? phrase : indexes[0]) - 180);
      hits.push({ course, source, fingerprint, page, seconds, score, excerpt: text.slice(start, start + 600) });
      hits.sort((a, b) => b.score - a.score);
      if (hits.length > 12) hits.pop();
    };
    async function walk(dir: string, depth: number, cache?: string) {
      if (depth > 12 || remaining <= 0 || await realpath(dir).catch(() => "") !== dir) return;
      for (const file of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        signal.throwIfAborted();
        if (--remaining < 0) return;
        if (file.name.startsWith(".")) continue;
        const path = join(dir, file.name);
        if (file.isDirectory() && !cache) await walk(path, depth + 1);
        if (!file.isFile()) continue;
        const source = path.slice(folder.length + 1);
        if (!cache && /\.(md|txt|tex|vtt|srt)$/i.test(path)) {
          const text = await read(path, 2000000).catch(() => "");
          for (let i = 0; i < text.length; i += 1800) add(source, text.slice(i, i + 2000));
        }
        if (!cache || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
        const raw = await read(path, 16000000).catch(() => "");
        if (!raw) continue;
        try {
          const data = JSON.parse(raw) as { pages?: string[]; units?: Unit[] };
          const fingerprint = file.name.slice(0, 64);
          const ref = fingerprint.slice(0, 12);
          data.pages?.forEach((p, i) => add(ref, p, i + 1, undefined, fingerprint));
          data.units?.forEach((u) => add((u.title || "Lecture or reading") + " · " + ref, u.quote, u.page, u.t, fingerprint));
        } catch { /* incomplete pipeline cache */ }
      }
    }
    await walk(folder, 0);
    for (const name of ["units", "text"]) await walk(join(folder, ".padsync", name), 0, name);
  }
  return { hits, truncated: remaining <= 0 };
}
