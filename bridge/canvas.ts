// Canvas → the course folder (plan §9.1, docs/developer/10-courses-and-pipeline.md). Before Update sources scans a course,
// the bridge downloads the course's Canvas files and announcements into <course>/Canvas/, so the
// scan finds them like anything you put there yourself. Downloads only: nothing is uploaded and
// nothing on this Mac is deleted. Uses a Canvas access token (Account → Settings → New access
// token), kept in bridge.json (mode 600). Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface CanvasConfig {
  /** e.g. https://canvas.nus.edu.sg */
  base: string;
  token?: string;
  /** Course folder name → Canvas course id (the number in the course's URL). */
  courses: Record<string, number | string>;
}

export interface CanvasReport {
  files: number;
  downloaded: string[];
  announcements: number;
  errors: string[];
}

type Fetch = typeof fetch;

interface CFile { id: number; display_name: string; folder_id: number; size: number; updated_at: string; url: string; locked_for_user?: boolean; hidden_for_user?: boolean }
interface CFolder { id: number; full_name: string }
interface CAnnouncement { id: number; title: string; message: string; posted_at: string | null }

interface State {
  files: Record<string, { path: string; updated_at: string; size: number }>;
  announcements: Record<string, { path: string; hash: string }>;
}

/** At most this big a file (lecture recordings come from Panopto, not here). */
export const MAX_CANVAS_FILE = 300 * 1024 * 1024;

/** A name safe as one path segment: no separators, no leading dot, nothing hidden. */
export function safeName(name: string) {
  const s = name.normalize("NFC").replace(/[/\\:\u0000-\u001f]/g, "-").replace(/^[.\s]+/, "").replace(/\s+$/, "").slice(0, 150);
  return s || "file";
}

/** The page's next link from Canvas's Link header. */
export function nextLink(header: string | null) {
  for (const part of (header ?? "").split(",")) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (m) return m[1];
  }
  return null;
}

/** An announcement's HTML as plain text with paragraphs. */
export function htmlToText(html: string) {
  return html
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

let tmpSeq = 0;

async function writeAtomic(file: string, data: Uint8Array | string) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${process.pid}.${Date.now()}.${++tmpSeq}.download`);
  await writeFile(tmp, data);
  await rename(tmp, file);
}

const exists = (p: string) => stat(p).then(() => true, () => false);

/** Pulls one course. `folder` is the course folder (<root>/<code>). */
export async function pullCanvas(cfg: CanvasConfig, course: string, folder: string, opts: { fetch?: Fetch; progress?: (line: string) => void; signal?: AbortSignal } = {}): Promise<CanvasReport> {
  const id = cfg.courses[course];
  const fetchImpl = opts.fetch ?? fetch;
  const report: CanvasReport = { files: 0, downloaded: [], announcements: 0, errors: [] };
  if (!id || !cfg.token) return report;
  const base = cfg.base.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${cfg.token}` };
  const statePath = join(folder, ".padsync", "canvas.json");
  const state: State = await readFile(statePath, "utf8").then((t) => JSON.parse(t) as State, () => ({ files: {}, announcements: {} }));
  const list = async <T>(path: string): Promise<T[]> => {
    const out: T[] = [];
    for (let url: string | null = `${base}/api/v1${path}${path.includes("?") ? "&" : "?"}per_page=100`; url; ) {
      const res = await fetchImpl(url, { headers, signal: opts.signal });
      if (res.status === 401) throw new Error("Canvas refused the token (expired?): make a new one and run `node bridge/padsync-bridge.ts canvas` again");
      if (!res.ok) throw new Error(`Canvas ${path.split("?")[0]}: HTTP ${res.status}`);
      out.push(...((await res.json()) as T[]));
      url = nextLink(res.headers.get("link"));
    }
    return out;
  };

  // Fetch folders, files, and announcements concurrently.
  const [foldersRes, filesRes, announcementsRes] = await Promise.allSettled([
    list<CFolder>(`/courses/${id}/folders`),
    list<CFile>(`/courses/${id}/files`),
    list<CAnnouncement>(`/announcements?context_codes[]=course_${id}&start_date=2000-01-01`),
  ]);

  // Files, in Canvas's folders (bounded concurrency = 4).
  try {
    if (foldersRes.status === "rejected") throw foldersRes.reason;
    if (filesRes.status === "rejected") throw filesRes.reason;
    const folders = new Map(foldersRes.value.map((f) => [f.id, f.full_name.replace(/^course files\/?/, "")]));
    const files = filesRes.value.filter((f) => !f.locked_for_user && !f.hidden_for_user);
    report.files = files.length;
    const toDownload: { f: CFile; rel: string }[] = [];
    for (const f of files) {
      if (opts.signal?.aborted) break;
      if (f.size > MAX_CANVAS_FILE) {
        report.errors.push(`${f.display_name}: over ${MAX_CANVAS_FILE / 1024 / 1024} MB, skipped`);
        continue;
      }
      const known = state.files[f.id];
      const sub = (folders.get(f.folder_id) ?? "").split("/").filter(Boolean).map(safeName);
      let rel = known?.path ?? ["Canvas", ...sub, safeName(f.display_name)].join("/");
      if (known && known.updated_at === f.updated_at && known.size === f.size && (await exists(join(folder, rel)))) continue;
      // A file of yours already at that path stays: Canvas's copy gets its own name.
      if (!known && (await exists(join(folder, rel)))) rel = rel.replace(/(\.[^./]+)?$/, (ext) => ` (Canvas)${ext}`);
      toDownload.push({ f, rel });
    }
    const downloadedByIdx: (string | undefined)[] = new Array(toDownload.length);
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(4, toDownload.length) }, async () => {
      while (nextIdx < toDownload.length && !opts.signal?.aborted) {
        const slot = nextIdx++;
        const { f, rel } = toDownload[slot];
        opts.progress?.(`Canvas: ${f.display_name}`);
        const res = await fetchImpl(f.url, { headers, signal: opts.signal });
        if (!res.ok) {
          report.errors.push(`${f.display_name}: HTTP ${res.status}`);
          continue;
        }
        await writeAtomic(join(folder, rel), new Uint8Array(await res.arrayBuffer()));
        state.files[f.id] = { path: rel, updated_at: f.updated_at, size: f.size };
        downloadedByIdx[slot] = rel;
      }
    });
    await Promise.all(workers);
    for (const rel of downloadedByIdx) if (rel) report.downloaded.push(rel);
  } catch (e) {
    if ((e as Error).name !== "AbortError") report.errors.push(`files: ${(e as Error).message}${/HTTP (403|404)/.test((e as Error).message) ? " (the course's Files may be hidden from students; download them by hand)" : ""}`);
  }

  // Announcements, one Markdown file each: dates and changes in them are admin sources.
  try {
    if (announcementsRes.status === "rejected") throw announcementsRes.reason;
    const items = announcementsRes.value;
    await Promise.all(
      items.map(async (a) => {
        const text = `# ${a.title}\n\nPosted ${a.posted_at ?? "(no date)"} on Canvas.\n\n${htmlToText(a.message ?? "")}\n`;
        const hash = createHash("sha256").update(text).digest("hex");
        const known = state.announcements[a.id];
        if (known?.hash === hash) return;
        const rel = known?.path ?? `Canvas/Announcements/${(a.posted_at ?? "").slice(0, 10) || "undated"} ${safeName(a.title).slice(0, 80)}.md`;
        await writeAtomic(join(folder, rel), text);
        state.announcements[a.id] = { path: rel, hash };
        report.announcements++;
      }),
    );
  } catch (e) {
    if ((e as Error).name !== "AbortError") report.errors.push(`announcements: ${(e as Error).message}`);
  }
  await writeAtomic(statePath, JSON.stringify(state));
  return report;
}
