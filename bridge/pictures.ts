// The pictures of a course run's pages. A week with its slides and book pages is several megabytes,
// far past what one result can carry (2 MB), and leaving the pictures out is what used to send the
// student back to the files. So they travel apart: a page names each picture by its content
// (src="#picture-<id>"), the bridge sends them ahead of the page in small requests, and the app puts
// them back before the page goes into the notebook (src/lib/run-pictures.ts), which then holds
// everything itself. Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExtract } from "./pipeline.ts";

export interface SentPicture { id: string; mime: "image/webp" | "image/jpeg" | "image/png"; data: string }

export type PictureKind = "jpg" | "webp";
export const MIME: Record<PictureKind, SentPicture["mime"]> = { jpg: "image/jpeg", webp: "image/webp" };

/** Base64 characters in one request (worker/src/api/jobs.ts PICTURE_BATCH_CHARS), with room for the rest of it. */
const BATCH_CHARS = 1_700_000;
const BATCH_COUNT = 50;

/**
 * A picture in sight is a JPEG: the page's PDF on the iPad keeps it as it is, where it would unpack a
 * WebP to ten times its size. One that starts in a drop-down is never in that PDF, so it can be a
 * smaller WebP.
 */
export const OPEN_PICTURE = { kind: "jpg", width: 1100, quality: 70 } as const;
export const FOLDED_PICTURE = { kind: "webp", width: 1100, quality: 50 } as const;

const IMG = /<img\b[^>]*>/g;
const SRC = /\ssrc="data:(image\/(?:jpeg|webp|png));base64,([A-Za-z0-9+/]+=*)"/;
const FOLDED = /\sdata-folded(?:="[^"]*")?/;
/** A picture's place on a page whose pictures travel apart. */
export const PICTURE_REF = /src="#picture-([0-9a-f]{32})"/g;

/** The page as it reads with its pictures in it and without the bridge's own marks. */
export const inlinePictures = (html: string) => html.replace(IMG, (tag) => tag.replace(FOLDED, ""));

export interface PictureTools {
  /** Smaller copies of picture files, in order (bridge/extract.py shrink). */
  shrink?: (files: string[], o: { kind: PictureKind; width: number; quality: number }) => Promise<Uint8Array[]>;
  send: (pictures: SentPicture[]) => Promise<unknown>;
}

/** One run's pictures: each is made smaller and sent once, however many pages show it. */
export class RunPictures {
  sent = new Set<string>();
  #waiting = new Map<string, SentPicture>();
  /** Per original and how it is shown: the name of what was sent for it. */
  #made = new Map<string, string>();
  #tools: PictureTools;
  #cache: string;
  /** `cache`: a folder for the smaller copies, so a week rendered again makes none. */
  constructor(tools: PictureTools, cache: string) {
    this.#tools = tools;
    this.#cache = cache;
  }

  /** A picture that is already the size it should be; returns the src that stands for it on a page. */
  add(data: Uint8Array, mime: SentPicture["mime"]) {
    return `#picture-${this.#name(Buffer.from(data).toString("base64"), mime)}`;
  }

  #name(data: string, mime: SentPicture["mime"]) {
    const id = createHash("sha256").update(mime).update(data).digest("hex").slice(0, 32);
    if (!this.sent.has(id)) this.#waiting.set(id, { id, mime, data });
    return id;
  }

  /** The page with its pictures named rather than in it, once every one of them has been sent. */
  async page(html: string): Promise<string> {
    const found = new Map<string, { mime: SentPicture["mime"]; data: string; folded: boolean }>();
    const keyOf = (data: string, folded: boolean) => `${folded ? "f" : "o"}${createHash("sha256").update(data).digest("hex").slice(0, 32)}`;
    for (const [tag] of html.matchAll(IMG)) {
      const m = tag.match(SRC);
      if (!m) continue;
      const folded = FOLDED.test(tag);
      found.set(keyOf(m[2], folded), { mime: m[1] as SentPicture["mime"], data: m[2], folded });
    }
    await this.#shrink([...found].filter(([key]) => !this.#made.has(key)));
    const out = html.replace(IMG, (tag) => {
      const m = tag.match(SRC);
      return (m ? tag.replace(SRC, ` src="#picture-${this.#made.get(keyOf(m[2], FOLDED.test(tag)))}"`) : tag).replace(FOLDED, "");
    });
    await this.#flush(new Set([...out.matchAll(PICTURE_REF)].map((m) => m[1])));
    return out;
  }

  async #shrink(list: [string, { mime: SentPicture["mime"]; data: string; folded: boolean }][]) {
    for (const folded of [false, true]) {
      const how = folded ? FOLDED_PICTURE : OPEN_PICTURE;
      const mine = list.filter(([, p]) => p.folded === folded);
      const cached = (key: string) => join(this.#cache, `${key}-${how.width}-${how.quality}.${how.kind}`);
      const todo: typeof mine = [];
      const small = new Map<string, Uint8Array>();
      for (const [key, p] of mine) {
        const have = await readFile(cached(key)).catch(() => null);
        if (have?.length) small.set(key, have);
        else todo.push([key, p]);
      }
      if (todo.length && this.#tools.shrink) {
        const dir = await mkdtemp(join(tmpdir(), "padsync-pictures-"));
        try {
          const files = await Promise.all(todo.map(async ([, p], i) => {
            const file = join(dir, `${i}.${p.mime.split("/")[1]}`);
            await writeFile(file, Buffer.from(p.data, "base64"));
            return file;
          }));
          const made = await this.#tools.shrink(files, how).catch(() => null);
          await mkdir(this.#cache, { recursive: true });
          for (const [i, [key]] of todo.entries()) if (made?.[i]?.length) {
            small.set(key, made[i]);
            await writeFile(cached(key), made[i]);
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      for (const [key, p] of mine) {
        const s = small.get(key);
        // A small original (a recording's frame) is left as it is.
        const use = s && s.length * 4 < p.data.length * 3 * 0.9;
        this.#made.set(key, this.#name(use ? Buffer.from(s).toString("base64") : p.data, use ? MIME[how.kind] : p.mime));
      }
    }
  }

  async #flush(ids: Set<string>) {
    let batch: SentPicture[] = [];
    let chars = 0;
    const send = async () => {
      if (!batch.length) return;
      await this.#tools.send(batch);
      for (const p of batch) {
        this.sent.add(p.id);
        this.#waiting.delete(p.id);
      }
      batch = [];
      chars = 0;
    };
    for (const id of ids) {
      if (this.sent.has(id)) continue;
      const p = this.#waiting.get(id);
      if (!p) throw new Error("a picture on the page was never made");
      if (batch.length && (chars + p.data.length > BATCH_CHARS || batch.length >= BATCH_COUNT)) await send();
      batch.push(p);
      chars += p.data.length;
    }
    await send();
  }
}

/** Files made in a folder that goes away: `make` fills it, and `names` are read back in order. */
async function filesFrom(make: (dir: string) => Promise<unknown>, names: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "padsync-clips-"));
  try {
    await make(dir);
    return await Promise.all(names.map((n) => readFile(join(dir, n)) as Promise<Uint8Array>));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const shrinkPictures = (uvBin?: string, signal?: AbortSignal): NonNullable<PictureTools["shrink"]> => (files, o) =>
  filesFrom((dir) => runExtract(["shrink", dir, o.kind, String(o.width), String(o.quality), ...files], uvBin || "uv", signal), files.map((_, i) => `${i}.${o.kind}`));

/** Each part's pictures on one sheet, named, for a model to look over (bridge/book-check.ts). */
export const partSheets = (uvBin?: string, signal?: AbortSignal) => (parts: { label: string; pictures: { label: string; data: Uint8Array }[] }[]) =>
  filesFrom(async (dir) => {
    const plan = await Promise.all(parts.map(async (p, i) => ({ label: p.label, pictures: await Promise.all(p.pictures.map(async ({ label, data }, k) => {
      const file = join(dir, `in-${i}-${k}`);
      await writeFile(file, data);
      return { label, file };
    })) })));
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan));
    await runExtract(["sheets", dir, join(dir, "plan.json")], uvBin || "uv", signal);
  }, parts.map((_, i) => `${i}.jpg`));

/** Whole pages with rulers, and the boxes cut from them so far. */
export const ruledPages = (uvBin?: string, signal?: AbortSignal) => (file: string, pages: { page: number; boxes: { label: string; box: number[] }[] }[]) =>
  filesFrom(async (dir) => {
    await writeFile(join(dir, "plan.json"), JSON.stringify(pages));
    await runExtract(["ruled", file, dir, join(dir, "plan.json")], uvBin || "uv", signal);
  }, pages.map((_, i) => `${i}.jpg`));

/** Pages of a PDF, or boxes on them ("36:0.1:0.2:0.9:0.5"), as pictures in the order asked. */
export const clipPages = (uvBin?: string, signal?: AbortSignal) => (file: string, specs: string[], o: { kind: PictureKind; width: number; quality: number }) =>
  filesFrom((dir) => runExtract(["clips", file, dir, o.kind, String(o.width), String(o.quality), ...specs], uvBin || "uv", signal), specs.map((_, i) => `${i}.${o.kind}`));

/** Asked for by a padSync that can't put pictures back, as every current one does (pipelineRequest in src/lib/pipeline.ts). */
export const outdatedApp = (req: { step?: string; pictures?: boolean }) => !req.pictures && (req.step === "process" || req.step === "pages");
export const OUTDATED_APP =
  "This padSync window is an older version, so its pages would come without most pictures and without the textbook. Reload it (on the Mac, quit padSync and open it again), then start this again. Nothing was used up.";
