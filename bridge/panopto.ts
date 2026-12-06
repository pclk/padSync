// Panopto → the course folder (docs/developer/10-courses-and-pipeline.md). Before Update sources scans a course, the bridge
// lists the course's Panopto folders and downloads recordings it hasn't got into
// <course>/Recordings/, so the scan finds them as video sources and the pipeline transcribes them.
//
// It's yt-dlp's own Panopto support (the same DeliveryInfo route as ~/Downloads/panopto-ytdlp.user.js),
// signed in with your browser's Panopto cookies (`--cookies-from-browser`) or an exported cookies
// file. Downloads only; nothing on this Mac is deleted. Erasable TypeScript only (see lib.ts).

import { spawn } from "node:child_process";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { safeName } from "./canvas.ts";

export interface PanoptoConfig {
  /** Read Panopto's sign-in from this browser: chrome, safari, firefox, edge, brave, arc… */
  browser?: string;
  /** Or a Netscape cookies file (exported, or written by yt-dlp). */
  cookies?: string;
  ytdlpBin?: string;
  /** Course folder name → Panopto folder (Sessions/List.aspx#folderID=…) or session (Viewer.aspx?id=…) URLs. */
  courses: Record<string, string[]>;
}

export interface PanoptoReport {
  listed: number;
  downloaded: string[];
  errors: string[];
}

/** Runs yt-dlp: each line of its output to `onLine`, resolves with its exit code and output. */
export type YtDlp = (args: string[], opts: { onLine?: (line: string) => void; signal?: AbortSignal }) => Promise<{ code: number; stdout: string; stderr: string }>;

export function ytdlp(bin = "yt-dlp"): YtDlp {
  return (args, opts) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], signal: opts.signal });
      let stdout = "";
      let stderr = "";
      let line = "";
      const feed = (d: Buffer) => {
        line += d.toString();
        let nl: number;
        while ((nl = line.search(/[\r\n]/)) >= 0) {
          if (nl) opts.onLine?.(line.slice(0, nl));
          line = line.slice(nl + 1);
        }
      };
      child.stdout.on("data", (d: Buffer) => {
        stdout += d;
        feed(d);
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d).slice(-4000);
        feed(d);
      });
      child.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error("yt-dlp isn't installed on this Mac (brew install yt-dlp ffmpeg)") : e));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

export function authArgs(cfg: Pick<PanoptoConfig, "browser" | "cookies">) {
  if (cfg.cookies) return ["--cookies", expand(cfg.cookies)];
  if (cfg.browser) return ["--cookies-from-browser", cfg.browser];
  return [];
}

/** What went wrong, in words that say what to do. */
export function explain(stderr: string, cfg: Pick<PanoptoConfig, "browser" | "cookies">) {
  const last = stderr.trim().split("\n").filter((l) => /ERROR/.test(l)).pop() ?? stderr.trim().split("\n").pop() ?? "failed";
  if (/40[13]|sign.?in|signed in|log.?in|authenticat|not authorized|private|registered users|cookies/i.test(last)) {
    return `Panopto wants you signed in: ${cfg.cookies ? `export the cookies again (${cfg.cookies})` : cfg.browser ? `sign in to Panopto in ${cfg.browser}` : 'add "browser" or "cookies" to the panopto settings'} (${last.replace(/^ERROR:\s*/, "").slice(0, 160)})`;
  }
  if (/panobf/i.test(last)) return "this recording is in Panopto's .panobf format, which yt-dlp can't download";
  return last.replace(/^ERROR:\s*/, "").slice(0, 300);
}

interface Entry { id: string; title: string; url: string }

interface State { sessions: Record<string, { path: string }> }

const exists = (p: string) => stat(p).then(() => true, () => false);

/** The sessions behind a folder or session URL. */
async function list(run: YtDlp, url: string, cfg: PanoptoConfig, signal?: AbortSignal): Promise<Entry[]> {
  const r = await run(["--flat-playlist", "-J", ...authArgs(cfg), url], { signal });
  if (r.code !== 0) throw new Error(explain(r.stderr, cfg));
  // yt-dlp only warns when Panopto refuses the folder listing (HTTP 500 when the sign-in is
  // missing or expired) and returns an empty folder: that's a failure, not "no recordings".
  const refused = /Unable to download JSON metadata: HTTP Error \d+/.exec(r.stderr);
  type Item = { id?: string; title?: string; url?: string; webpage_url?: string };
  const info = JSON.parse(r.stdout) as Item & { entries?: Item[] };
  // A session URL lists itself; a folder, its sessions.
  const entries: Item[] = info.entries ?? [{ ...info, url: info.webpage_url ?? url }];
  if (!entries.length && refused) throw new Error(explain(`ERROR: Panopto refused the folder listing (${refused[0].replace(/^.*: /, "")}); not signed in?`, cfg));
  const origin = new URL(url).origin;
  return entries
    .filter((e) => typeof e.id === "string" && e.id)
    .map((e) => ({
      id: e.id!,
      title: e.title?.trim() || e.id!,
      url: e.url && /^https:/.test(e.url) ? e.url : `${origin}/Panopto/Pages/Viewer.aspx?id=${encodeURIComponent(e.id!)}`,
    }));
}

/** Pulls one course's recordings. `folder` is the course folder (<root>/<code>). */
export async function pullPanopto(cfg: PanoptoConfig, course: string, folder: string, opts: { run?: YtDlp; progress?: (line: string) => void; signal?: AbortSignal } = {}): Promise<PanoptoReport> {
  const urls = cfg.courses[course] ?? [];
  const report: PanoptoReport = { listed: 0, downloaded: [], errors: [] };
  if (!urls.length) return report;
  const run = opts.run ?? ytdlp(cfg.ytdlpBin);
  const statePath = join(folder, ".padsync", "panopto.json");
  const state: State = await readFile(statePath, "utf8").then((t) => JSON.parse(t) as State, () => ({ sessions: {} }));
  const save = async () => {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(`${statePath}.tmp`, JSON.stringify(state));
    await rename(`${statePath}.tmp`, statePath);
  };

  const sessions = new Map<string, Entry>();
  for (const url of urls) {
    try {
      for (const e of await list(run, url, cfg, opts.signal)) if (!sessions.has(e.id)) sessions.set(e.id, e);
    } catch (e) {
      if (opts.signal?.aborted) return report;
      report.errors.push(`${url}: ${(e as Error).message}`);
    }
  }
  report.listed = sessions.size;
  const todo: Entry[] = [];
  for (const e of sessions.values()) {
    const known = state.sessions[e.id];
    if (!known || !(await exists(join(folder, known.path)))) todo.push(e);
  }
  const taken = new Set(Object.values(state.sessions).map((s) => s.path.toLowerCase()));
  for (const [i, e] of todo.entries()) {
    if (opts.signal?.aborted) break;
    let name = safeName(e.title).slice(0, 120);
    if (taken.has(`recordings/${name}.mp4`.toLowerCase())) name = `${name} (${e.id.slice(0, 8)})`;
    const dir = join(folder, "Recordings");
    await mkdir(dir, { recursive: true });
    let last = 0;
    opts.progress?.(`Panopto (${i + 1}/${todo.length}): ${e.title}`);
    const r = await run(
      [
        ...authArgs(cfg), "--no-overwrites", "--no-playlist", "--newline",
        "--concurrent-fragments", "8", "--retries", "10", "--fragment-retries", "10",
        "-f", "b[ext=mp4]/bv*+ba/b", "--merge-output-format", "mp4",
        "-o", join(dir, `${name.replace(/%/g, "%%")}.%(ext)s`),
        "--print", "after_move:filepath", "--no-simulate",
        e.url,
      ],
      {
        signal: opts.signal,
        onLine: (line) => {
          const m = /\[download\]\s+(\d+)(?:\.\d+)?%/.exec(line);
          // Every 10%, so the progress shows movement without a line per fragment.
          if (m && Number(m[1]) >= last + 10) {
            last = Number(m[1]) - (Number(m[1]) % 10);
            opts.progress?.(`Panopto (${i + 1}/${todo.length}): ${e.title} · ${last}%`);
          }
        },
      },
    ).catch((err: Error) => ({ code: 1, stdout: "", stderr: `ERROR: ${err.message}` }));
    if (opts.signal?.aborted) break;
    const file = r.stdout.trim().split("\n").filter((l) => l.startsWith("/")).pop();
    if (r.code !== 0 || !file) {
      report.errors.push(`${e.title}: ${explain(r.stderr, cfg)}`);
      continue;
    }
    const rel = relative(folder, file).split("\\").join("/");
    state.sessions[e.id] = { path: rel };
    taken.add(rel.toLowerCase());
    report.downloaded.push(rel);
    await save();
  }
  await save();
  return report;
}
