// Lectern on the bridge: the lecture library (~/Lectern/library, written by the lecture-exam-prep skill in
// ~/Repo/lectern) served from this Mac, so padSync's Lecture tab can play the recordings on any device.
//
//   <library>/<MODULE>/module.json            { code, title, sources: SourceSummary[], packs: [{file, title}] }
//   <library>/<MODULE>/sources/<id>.json      words, cuts, pauses, chapters, examples
//   <library>/<MODULE>/media/<id>.mp4         browser proxy of the recording (media/<h>p/<id>.mp4: lower quality)
//   <library>/<MODULE>/packs/<file>.pdf       annotation packs
//   <library>/.lectern-state.json             progress, shared with Lectern's own player
//
// The server listens on 127.0.0.1 only. A Cloudflare tunnel (cloudflared) gives it an https address, which the
// bridge reports to padSync (/api/bridge/lectern). Every request must carry a ticket padSync signed with this
// bridge's token hash (worker/src/api/bridge.ts lecternTicket), so the address alone opens nothing.
// Uses only erasable syntax, like the rest of bridge/.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream";

export interface LecternConfig {
  /** The library folder (default ~/Lectern/library). */
  library?: string;
  /** Local port of the library server (default 4749). */
  port?: number;
  cloudflaredBin?: string;
  /** A named tunnel with a fixed address (`cloudflared tunnel create` + `route dns`); without one, a quick
   *  tunnel on a random trycloudflare.com address that padSync learns each time the bridge starts. */
  tunnel?: { name: string; hostname: string };
}

export const LECTERN_PORT = 4749;
export const defaultLibrary = () => path.join(homedir(), "Lectern", "library");
const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

// ---------------------------------------------------------------------------------------------
// The library (a port of ~/Repo/lectern/server/library.ts).

// A single path segment: no separators and no leading dot, so never "." or "..".
const SAFE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

type Json = Record<string, unknown>;
type Word = [number, number, string];
interface SourceSummary extends Json { id: string; title: string; label: string }
interface Module { code: string; title: string; sources: SourceSummary[]; packs: { file: string; title: string }[] }
interface Source extends Json { words: Word[]; cuts: unknown[]; pauses: unknown[]; chapters: unknown[]; examples: Json[] }
export type SyncState = Record<string, Record<string, { v: unknown; at: number }>>;

export class LibraryStore {
  readonly root: string;
  private modules: Module[] = [];
  private stamp = "";
  private sources = new Map<string, { mtime: number; src: Source }>();
  private clock = 0;

  constructor(root: string) {
    this.root = path.resolve(expand(root));
  }

  private moduleDirs(): string[] {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root).filter((d) => SAFE.test(d) && fs.existsSync(path.join(this.root, d, "module.json"))).sort();
  }

  library(): { modules: Module[] } {
    const dirs = this.moduleDirs();
    const stamp = dirs.map((d) => `${d}:${fs.statSync(path.join(this.root, d, "module.json")).mtimeMs}`).join("|");
    if (stamp !== this.stamp) {
      // one unreadable module.json must not take the whole library down
      this.modules = dirs.flatMap((d) => {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(this.root, d, "module.json"), "utf8")) as Partial<Module>;
          return [{ ...m, code: m.code ?? d, title: m.title ?? d, sources: m.sources ?? [], packs: m.packs ?? [] }];
        } catch {
          return [];
        }
      });
      this.stamp = stamp;
    }
    return { modules: this.modules };
  }

  source(module: string, id: string): Source | null {
    if (!SAFE.test(module) || !SAFE.test(id)) return null;
    const file = path.join(this.root, module, "sources", `${id}.json`);
    if (!fs.existsSync(file)) return null;
    const mtime = fs.statSync(file).mtimeMs;
    const hit = this.sources.get(file);
    if (hit && hit.mtime === mtime) return hit.src;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Source>;
      const src = { ...raw, words: raw.words ?? [], cuts: raw.cuts ?? [], pauses: raw.pauses ?? [], chapters: raw.chapters ?? [], examples: raw.examples ?? [] };
      this.sources.set(file, { mtime, src });
      return src;
    } catch {
      return null;
    }
  }

  /** Path of a servable file inside a module folder (media/ or packs/), or null. */
  file(module: string, kind: "media" | "packs", name: string, tier?: number): string | null {
    if (!SAFE.test(module) || !SAFE.test(name)) return null;
    const p = tier ? path.join(this.root, module, kind, `${tier}p`, name) : path.join(this.root, module, kind, name);
    if (!p.startsWith(this.root + path.sep)) return null;
    return fs.existsSync(p) && fs.statSync(p).isFile() ? p : null;
  }

  /** Heights of the lower-quality copies made for a recording, highest first. */
  tiers(module: string, id: string): number[] {
    if (!SAFE.test(module) || !SAFE.test(id)) return [];
    const dir = path.join(this.root, module, "media");
    try {
      return fs.readdirSync(dir).filter((d) => /^\d{3,4}p$/.test(d) && fs.existsSync(path.join(dir, d, `${id}.mp4`)))
        .map((d) => parseInt(d, 10)).sort((a, b) => b - a);
    } catch {
      return [];
    }
  }

  search(q: string, limit = 60) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hits: { module: string; source: string; sourceTitle: string; sourceLabel: string; start: number; text: string }[] = [];
    if (!terms.length) return hits;
    for (const m of this.library().modules) {
      for (const s of m.sources) {
        const w = this.source(m.code, s.id)?.words ?? [];
        // slide a 12-word window; report each window containing every term once
        for (let i = 0; i < w.length; i++) {
          if (!w[i][2].toLowerCase().includes(terms[0])) continue;
          const text = w.slice(Math.max(0, i - 4), i + 12).map((x) => x[2]).join(" ");
          const lower = text.toLowerCase();
          if (terms.every((t) => lower.includes(t))) {
            hits.push({ module: m.code, source: s.id, sourceTitle: s.title, sourceLabel: s.label, start: w[i][0], text });
            i += 12;
            if (hits.length >= limit) return hits;
          }
        }
      }
    }
    return hits;
  }

  /** Every worked example in a module, in watch order. */
  examples(module: string) {
    const m = this.library().modules.find((x) => x.code === module);
    if (!m) return [];
    return m.sources.flatMap((s) => (this.source(m.code, s.id)?.examples ?? []).map((e) => ({ ...e, module: m.code, source: s.id, sourceTitle: s.title, sourceLabel: s.label })));
  }

  private statePath() {
    return path.join(this.root, ".lectern-state.json");
  }

  /** Progress shared by every device: {store: {key: {v, at}}}, the same file Lectern's own server keeps. */
  state(): SyncState {
    try {
      return JSON.parse(fs.readFileSync(this.statePath(), "utf8")) as SyncState;
    } catch {
      return {};
    }
  }

  /** Every entry a client sends is accepted and stamped with this server's increasing clock: the last to arrive wins. */
  mergeState(patch: SyncState): SyncState {
    const cur = this.state();
    const bad = (k: string) => k === "__proto__" || k === "constructor" || k === "prototype";
    for (const [store, entries] of Object.entries(patch)) {
      if (!SAFE.test(store) || bad(store) || typeof entries !== "object" || !entries) continue;
      if (!Object.hasOwn(cur, store)) cur[store] = {};
      for (const [k, e] of Object.entries(entries)) {
        if (bad(k) || typeof e !== "object" || !e) continue;
        this.clock = Math.max(Date.now(), this.clock + 1);
        cur[store][k] = { v: e.v ?? null, at: this.clock };
      }
    }
    const tmp = this.statePath() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(cur));
    fs.renameSync(tmp, this.statePath());
    return cur;
  }
}

// ---------------------------------------------------------------------------------------------
// Tickets. padSync signs {lectern: <login>, exp} with HMAC-SHA256 keyed by the hex SHA-256 of this bridge's
// device token (the hash it stores), in its token format: base64url(json).base64url(mac).

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function makeTicket(body: Record<string, unknown>, key: string) {
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

export function verifyTicket(ticket: string | null, key: string, now = Date.now()): boolean {
  if (!ticket) return false;
  const [payload, sig] = ticket.split(".");
  if (!payload || !sig) return false;
  const want = Buffer.from(createHmac("sha256", key).update(payload).digest("base64url"));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
  try {
    const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    return typeof body.lectern === "string" && typeof body.exp === "number" && body.exp > now;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The server.

const MIME: Record<string, string> = { ".mp4": "video/mp4", ".pdf": "application/pdf" };

/** A course file's type for the Sources page's preview. Text of any kind goes as plain text, so a
 *  page (.html, .svg) never runs in the browser; anything else is a download. */
const FILE_MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav",
};
const TEXT_EXT = new Set([".md", ".txt", ".csv", ".json", ".tex", ".py", ".java", ".c", ".cpp", ".h", ".js", ".ts", ".ipynb", ".html", ".htm", ".svg", ".xml", ".yaml", ".yml", ".r", ".m", ".sql"]);

/**
 * `<root>/<course>/<rel>` when it is a regular file inside the course's folder: no `..`, no hidden
 * names, and no symlink leading out (both sides resolved). Null otherwise.
 */
export function courseFile(root: string, course: string, rel: string[]): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(course) || !rel.length) return null;
  if (rel.some((p) => !p || p.startsWith(".") || p.includes("\\") || p.includes("\0"))) return null;
  try {
    const folder = fs.realpathSync(path.join(root, course));
    const file = fs.realpathSync(path.join(folder, ...rel));
    if (!file.startsWith(folder + path.sep) || !fs.statSync(file).isFile()) return null;
    return file;
  } catch {
    return null;
  }
}

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, head: Record<string, string>, type?: string) {
  const stat = fs.statSync(file);
  const base = { ...head, "content-type": type ?? MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", "accept-ranges": "bytes", "cache-control": "private, max-age=3600", "last-modified": stat.mtime.toUTCString() };
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    let start = range[1] ? Number(range[1]) : stat.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1;
    start = Math.max(0, start);
    end = Math.min(stat.size - 1, end);
    if (start > end || start >= stat.size) {
      res.writeHead(416, { ...head, "content-range": `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": String(end - start + 1) });
    if (req.method === "HEAD") return res.end();
    // pipeline closes the file when the browser aborts a range request (it does on every seek)
    pipeline(fs.createReadStream(file, { start, end }), res, () => {});
    return;
  }
  res.writeHead(200, { ...base, "content-length": String(stat.size) });
  if (req.method === "HEAD") return res.end();
  pipeline(fs.createReadStream(file), res, () => {});
}

/**
 * The request handler: the library API, the recordings with range support, and progress. `origins` may call it
 * from a page (CORS); `key` checks tickets, sent as `?k=` (a <video> can't send headers) or a Bearer header.
 */
/** Dialogue mode's voice (src/lib/voice.ts): a sentence spoken on this Mac as a WAV, or null when off. */
/** A sentence of the AI's voice as a WAV; the times (ms) go back in Server-Timing for the latency trace. */
export type SpeakFn = (text: string, signal?: AbortSignal) => Promise<{ wav: Buffer; waitMs?: number; computeMs?: number; early?: boolean } | null>;

/** A dialogue turn's spoken cues after the first `after` (bridge/cues.ts), waiting for one. */
export type CuesFn = (jobId: string, after: number, signal: AbortSignal) => Promise<{ cues: string[]; done: boolean }>;

/**
 * `local`: this server on 127.0.0.1, which a page on this Mac can reach without the tunnel's round
 * trip (src/lib/voice.ts); `id` tells this bridge from any other that answers on the port.
 */
export function lecternHandler(store: LibraryStore, o: { key: string; origins: string[]; speak?: SpeakFn; warm?: () => void; cues?: CuesFn; uvBin?: string; sourcesRoot?: string | null; local?: { port: number; id: string } }) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> = origin && o.origins.includes(origin)
      ? { "access-control-allow-origin": origin, vary: "origin", "access-control-allow-headers": "authorization, content-type, range", "access-control-allow-methods": "GET, HEAD, PUT, OPTIONS", "access-control-expose-headers": "content-range, content-length, accept-ranges, server-timing", "access-control-max-age": "86400" }
      : {};
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "OPTIONS") {
        // A public page asking for 127.0.0.1 (Private Network Access) needs the extra yes.
        const pna = cors["access-control-allow-origin"] && req.headers["access-control-request-private-network"] === "true";
        res.writeHead(204, pna ? { ...cors, "access-control-allow-private-network": "true" } : cors);
        return res.end();
      }
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (url.pathname === "/health") return json(200, { ok: true, ...(o.local ? { id: o.local.id } : {}) });
      const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;
      if (!verifyTicket(url.searchParams.get("k") ?? bearer, o.key)) return json(401, { error: "missing or expired ticket" });

      if (parts[0] === "api" && parts[1] === "state" && parts.length === 2) {
        if (req.method === "GET") return json(200, store.state());
        if (req.method !== "PUT") return json(405, { error: "method not allowed" });
        let body = "";
        let tooBig = false;
        req.setEncoding("utf8");
        req.on("data", (c: string) => {
          body += c;
          if (body.length > 4_000_000 && !tooBig) {
            tooBig = true;
            json(413, { error: "too large" });
            req.destroy();
          }
        });
        req.on("end", () => {
          if (tooBig) return;
          try {
            json(200, store.mergeState(JSON.parse(body)));
          } catch (e) {
            json(400, { error: String(e) });
          }
        });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") return json(405, { error: "method not allowed" });
      if (parts[0] === "api") {
        if (parts[1] === "library" && parts.length === 2) return json(200, store.library());
        if (parts[1] === "source" && parts.length === 4) {
          const src = store.source(parts[2], parts[3]);
          return src ? json(200, { ...src, tiers: store.tiers(parts[2], parts[3]) }) : json(404, { error: "no such recording" });
        }
        if (parts[1] === "examples" && parts.length === 3) return json(200, store.examples(parts[2]));
        if (parts[1] === "search" && parts.length === 2) return json(200, store.search(url.searchParams.get("q") ?? ""));
        // Dialogue heard you start talking (src/lib/voice.ts warmSpeech): get ready for the turn coming.
        if (parts[1] === "warm" && parts.length === 2) {
          o.warm?.();
          return json(200, { ok: true, ...(o.local ? { local: o.local } : {}) });
        }
        if (parts[1] === "cues" && parts.length === 2) {
          const job = url.searchParams.get("job") ?? "";
          const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
          if (!/^[\w-]{1,80}$/.test(job)) return json(400, { error: "which job?" });
          if (!o.cues) return json(200, { cues: [], done: true });
          const abort = new AbortController();
          res.on("close", () => abort.abort());
          o.cues(job, after, abort.signal).then(
            (r) => !res.headersSent && !res.destroyed && json(200, r),
            (e: Error) => !res.headersSent && !res.destroyed && json(500, { error: e.message }),
          );
          return;
        }
        if (parts[1] === "speak" && parts.length === 2) {
          const text = (url.searchParams.get("text") ?? "").trim().slice(0, 2000);
          if (!text) return json(400, { error: "nothing to say" });
          if (!o.speak) return json(503, { error: "speech is off on this Mac" });
          const abort = new AbortController();
          res.on("close", () => abort.abort());
          o.speak(text, abort.signal).then(
            (spoken) => {
              if (res.headersSent || res.destroyed) return;
              if (!spoken) return json(503, { error: "speech is off on this Mac" });
              const { wav, waitMs, computeMs, early } = spoken;
              // `early`: made ahead, as the model wrote it (Speech.prepare); the wait is then only for the rest of it.
              const timing = [waitMs !== undefined && `wait;dur=${waitMs}`, computeMs !== undefined && `synth;dur=${computeMs}`, early && "early"].filter(Boolean).join(", ");
              res.writeHead(200, { ...cors, "content-type": "audio/wav", "content-length": String(wav.length), "cache-control": "no-store", ...(timing ? { "server-timing": timing } : {}) });
              res.end(req.method === "HEAD" ? undefined : wav);
            },
            (e: Error) => !res.headersSent && !res.destroyed && json(500, { error: e.message }),
          );
          return;
        }
        return json(404, { error: "unknown endpoint" });
      }
      // Same ticket and path checks as the original. No scan, download or model call.
      if (parts[0] === "inspect" && parts.length >= 3 && req.method === "GET") {
        const file = o.sourcesRoot ? courseFile(o.sourcesRoot, parts[1], parts.slice(2)) : null;
        if (!file || !/\.pdf$/i.test(file)) return json(404, {error:"No such PDF. Scan the folder again."});
        const stop = new AbortController();
        res.once("close", () => stop.abort());
        const work = path.join(o.sourcesRoot!, parts[1], ".padsync");
        void import("./inspect-pdf.ts").then(({inspectPdf}) =>
          inspectPdf(file, work, url.searchParams.get("fp") ?? "", url.searchParams.get("pages"), o.uvBin, stop.signal)
        ).then(data=>{ if (!res.destroyed) json(200, data); },
          (e:Error)=>{ if (!res.destroyed) json(400, {error:e.message}); });
        return;
      }
      // A course's file for the Sources page's preview (docs/developer/10-courses-and-pipeline.md): /files/<course>/<path…>
      if (parts[0] === "files" && parts.length >= 3) {
        const file = o.sourcesRoot ? courseFile(o.sourcesRoot, parts[1], parts.slice(2)) : null;
        if (!file) return json(404, { error: "no such file" });
        const ext = path.extname(file).toLowerCase();
        const type = FILE_MIME[ext] ?? (TEXT_EXT.has(ext) ? "text/plain; charset=utf-8" : "application/octet-stream");
        return sendFile(req, res, file, { ...cors, "x-content-type-options": "nosniff" }, type);
      }
      if ((parts[0] === "media" || parts[0] === "packs") && parts.length === 3) {
        // ?q=540 asks for a lower-quality copy; without one, the full proxy is served instead
        const q = Number(url.searchParams.get("q"));
        const file = (parts[0] === "media" && Number.isInteger(q) && q > 0 && store.file(parts[1], "media", parts[2], q)) || store.file(parts[1], parts[0], parts[2]);
        return file ? sendFile(req, res, file, cors) : json(404, { error: "not found" });
      }
      return json(404, { error: "not found" });
    } catch (e) {
      if (!res.headersSent) json(500, { error: String(e) });
    }
  };
}

// ---------------------------------------------------------------------------------------------
// The tunnel.

export function cloudflaredVersion(bin = "cloudflared"): string | null {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim().split("\n")[0] : null;
}

/** The address a quick tunnel prints once it is up. */
export const QUICK_TUNNEL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** How often a running tunnel's public address is checked, and how many misses in a row restart it. */
export const TUNNEL_CHECK_MS = 2 * 60_000;
export const TUNNEL_MISSES = 3;

/** Whether the tunnel's public address still reaches this server: any answer from it, even a 401, but not
 *  Cloudflare's own 530 (no tunnel behind the address) or a name that no longer resolves. */
export async function tunnelAnswers(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    await res.body?.cancel();
    return res.status !== 530;
  } catch {
    return false;
  }
}

/**
 * Keeps a cloudflared tunnel to the local server running, restarting it when it exits, and says what its public
 * address is (null while down). cloudflared can keep running after its address is gone (a quick tunnel's, after
 * the Mac sleeps), so the address is checked every `checkMs`, and the tunnel restarted after `misses` misses.
 */
export function runTunnel(o: {
  bin: string; port: number; tunnel?: LecternConfig["tunnel"]; onUrl: (url: string | null) => void; log: (...a: unknown[]) => void;
  check?: (url: string) => Promise<boolean>; checkMs?: number; misses?: number; restartMs?: number;
}) {
  const check = o.check ?? tunnelAnswers;
  const checkMs = o.checkMs ?? TUNNEL_CHECK_MS;
  const misses = o.misses ?? TUNNEL_MISSES;
  let child: ChildProcess | null = null;
  let stopped = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  const watchUrl = (proc: ChildProcess, url: string) => {
    let missed = 0;
    let checking = false;
    watch = setInterval(async () => {
      if (checking) return;
      checking = true;
      const ok = await check(url);
      checking = false;
      if (stopped || child !== proc) return;
      missed = ok ? 0 : missed + 1;
      if (missed < misses) return;
      o.log(`lectern: ${url} no longer answers; reopening the tunnel`);
      proc.kill("SIGTERM");
    }, checkMs);
  };
  const start = () => {
    if (stopped) return;
    const local = `http://127.0.0.1:${o.port}`;
    const args = o.tunnel
      ? ["tunnel", "--no-autoupdate", "run", "--url", local, o.tunnel.name]
      : ["tunnel", "--no-autoupdate", "--url", local];
    const startedAt = Date.now();
    const proc = spawn(o.bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    child = proc;
    let announced = false;
    let buf = "";
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      buf = (buf + chunk).slice(-4000);
      if (announced) return;
      // a named tunnel is up once it registers a connection; a quick one prints its address
      const url = o.tunnel ? (/Registered tunnel connection/.test(buf) ? `https://${o.tunnel.hostname}` : null) : buf.match(QUICK_TUNNEL_RE)?.[0];
      if (url) {
        announced = true;
        failures = 0;
        o.onUrl(url);
        watchUrl(proc, url);
      }
    });
    proc.on("error", (e) => o.log(`lectern: cloudflared failed to start: ${e.message}`));
    proc.on("exit", (code) => {
      child = null;
      clearInterval(watch);
      if (stopped) return;
      o.onUrl(null);
      if (Date.now() - startedAt > 60_000) failures = 0;
      const wait = Math.min(60_000, (o.restartMs ?? 2000) * 2 ** Math.min(failures++, 5));
      o.log(`lectern: tunnel exited (${code ?? "signal"}); restarting in ${Math.round(wait / 1000)}s`);
      timer = setTimeout(start, wait);
    });
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(watch);
    child?.kill("SIGTERM");
  };
}

/**
 * Starts the library server and its tunnel. `report` is called with each new public address (null when it goes
 * away); the bridge sends it to padSync. Returns a stop function.
 */
export async function startLectern(o: { cfg: LecternConfig; token: string; server: string; report: (url: string | null) => void; log: (...a: unknown[]) => void; speak?: SpeakFn; warm?: () => void; cues?: CuesFn; uvBin?: string; sourcesRoot?: string | null }) {
  const store = new LibraryStore(o.cfg.library ?? defaultLibrary());
  const port = o.cfg.port ?? LECTERN_PORT;
  const origins = [o.server, "http://localhost:3000"];
  const server = http.createServer(lecternHandler(store, { key: tokenHash(o.token), origins, speak: o.speak, warm: o.warm, cues: o.cues, uvBin:o.uvBin, sourcesRoot: o.sourcesRoot, local: { port, id: randomBytes(9).toString("base64url") } }));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  o.log(`lectern: ${store.library().modules.length} module(s) in ${store.root}, served on 127.0.0.1:${port}`);
  const bin = o.cfg.cloudflaredBin ?? "cloudflared";
  const version = cloudflaredVersion(bin);
  let stopTunnel = () => {};
  if (!version) o.log("lectern: cloudflared not found (brew install cloudflared), so only this Mac can reach the lectures");
  else {
    o.log(`lectern: ${version}, opening a ${o.cfg.tunnel ? `tunnel to ${o.cfg.tunnel.hostname}` : "quick tunnel"}`);
    stopTunnel = runTunnel({ bin, port, tunnel: o.cfg.tunnel, log: o.log, onUrl: (url) => {
      if (url) o.log(`lectern: reachable at ${url}`);
      o.report(url);
    } });
  }
  return () => {
    stopTunnel();
    server.close();
    server.closeAllConnections();
  };
}
