// Saved writing that a change can be taken back from (docs/developer/10-courses-and-pipeline.md, "Revise, or
// rewrite from scratch"). A revision is saved before you review it, so its file keeps the lesson it
// replaced beside it, under the job's id. A run told that you discarded that job reads the lesson
// from before it, and so does the job itself when the bridge restarts and does it again.
// Erasable TypeScript only (see lib.ts).

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function readCache<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writeCache(file: string, v: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  await writeFile(tmp, JSON.stringify(v));
  await rename(tmp, file);
}

type Entry = { replaces?: { id: string; value: Entry | null } };

/** Changes in a row that can still be taken back. */
const DEPTH = 4;
const upTo = (v: Entry | null, n: number): Entry | null => {
  if (!v?.replaces) return v;
  const { replaces, ...rest } = v;
  return n > 1 ? { ...rest, replaces: { id: replaces.id, value: upTo(replaces.value, n - 1) } } : rest;
};

export interface KeptWriting {
  read<T extends object>(file: string): Promise<T | null>;
  /** `before`: where the writing it replaces is, when that has another name. */
  write(file: string, value: object, before?: string): Promise<void>;
}

/** The saved writing as one run sees it: without the changes in `undone`; what it writes is `change`'s. */
export function keptWriting(undone: Iterable<string> = [], change?: string): KeptWriting {
  const gone = new Set(undone);
  const current = async (file: string) => {
    let v = await readCache<Entry>(file);
    while (v?.replaces && gone.has(v.replaces.id)) v = v.replaces.value;
    return v;
  };
  return {
    async read<T extends object>(file: string) {
      const v = await current(file);
      if (!v?.replaces) return v as T | null;
      const { replaces: _, ...rest } = v;
      void _;
      return rest as T;
    },
    async write(file, value, before) {
      const was = change ? (await current(file)) ?? (before ? await current(before) : null) : null;
      await writeCache(file, change ? { ...value, replaces: { id: change, value: upTo(was, DEPTH - 1) } } : value);
    },
  };
}
