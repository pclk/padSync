// `padsync-bridge doctor [COURSE] [--deep]`: is this Mac ready to run a course through the study
// pipeline (docs/developer/10-courses-and-pipeline.md)? One line per thing it needs, with how to fix what's missing.
// Nothing is changed. --deep also signs in to Panopto (which may ask for Keychain access).
// Erasable TypeScript only (see lib.ts).

import { spawnSync } from "node:child_process";
import { access, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BridgeApi, type BridgeConfig } from "./lib.ts";
import { defaultSourcesRoot, scanCourse } from "./sources.ts";
import { defaultLibrary, cloudflaredVersion } from "./lectern.ts";
import { PY_PACKAGES } from "./pipeline.ts";
import { authArgs, explain, ytdlp } from "./panopto.ts";

export type Status = "ok" | "warn" | "fail";
export interface Check {
  name: string;
  status: Status;
  detail: string;
  fix?: string;
}

const version = (bin: string, args = ["--version"]) => {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split("\n")[0] : null;
};
const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());
const exists = (p: string) => stat(p).then(() => true, () => false);

export async function runChecks(cfg: BridgeConfig | null, course: string | undefined, opts: { deep?: boolean; fetch?: typeof fetch } = {}): Promise<Check[]> {
  const f = opts.fetch ?? fetch;
  const out: Check[] = [];
  const add = (name: string, status: Status, detail: string, fix?: string) => out.push({ name, status, detail, ...(fix ? { fix } : {}) });

  if (!cfg) {
    add("bridge", "fail", "not set up", "pbpaste | node bridge/padsync-bridge.ts setup --server https://p.siew.dev");
    return out;
  }
  try {
    const me = await new BridgeApi(cfg).whoami();
    add("bridge", "ok", `${cfg.server}, device "${me.device.name}"`);
  } catch (e) {
    add("bridge", "fail", `can't reach padSync: ${(e as Error).message}`, "check the network, or make a new device token in padSync → Settings and run setup again");
  }
  const claude = version(cfg.claudeBin ?? "claude");
  add("claude", claude ? "ok" : "fail", claude ?? "not found", claude ? undefined : "install Claude Code and sign in (the pipeline's AI runs through it)");

  // Text, figures and OCR (bridge/extract.py) run under uv with pinned packages.
  const uvBin = cfg.speech ? (cfg.speech.uvBin ?? "uv") : "uv";
  const uv = version(uvBin);
  if (!uv) add("uv", "fail", "not found", "brew install uv (reads PDFs, figures, OCR, and transcribes recordings)");
  else {
    const r = spawnSync(uvBin, ["run", "--no-project", "--quiet", "--python", "3.12", ...PY_PACKAGES.flatMap((p) => ["--with", p]), "python", "-c", "import pypdf, pypdfium2, PIL, ocrmac, fontTools"], { encoding: "utf8", timeout: 600_000 });
    add("pdf text", r.status === 0 ? "ok" : "fail", r.status === 0 ? `${uv}; pypdf, pdfium, OCR ready` : (r.stderr.trim().split("\n").pop() ?? "failed"), r.status === 0 ? undefined : "check the network (uv downloads the packages once)");
  }
  for (const [bin, why] of [["ffmpeg", "key frames from recordings"], ["ffprobe", "recording lengths for Lectern"]] as const) {
    const v = version(bin, ["-version"]);
    add(bin, v ? "ok" : "warn", v ? v.replace(/ Copyright.*$/, "") : `not found: no ${why}`, v ? undefined : "brew install ffmpeg");
  }
  const model = join(homedir(), ".cache", "huggingface", "hub", "models--mlx-community--parakeet-tdt-0.6b-v3");
  if (cfg.speech === false) add("speech", "warn", "turned off: recordings can't be transcribed", 'remove "speech": false from bridge.json');
  else add("speech", "ok", (await exists(model)) ? "Parakeet model downloaded" : "Parakeet model downloads (1.2 GB) on the first recording");

  // The course folder.
  if (cfg.sources === false) add("sources", "fail", "turned off in bridge.json", 'remove "sources": false from bridge.json');
  else {
    const root = expand((cfg.sources || {}).root ?? defaultSourcesRoot());
    if (!course) add("sources", (await exists(root)) ? "ok" : "warn", `${root}${(await exists(root)) ? "" : " (not made yet)"}`, (await exists(root)) ? undefined : `mkdir -p "${root}/<COURSE>" and put the course's files in it`);
    else {
      const scan = await scanCourse(course, cfg.sources || {});
      if (!scan.found) add(`course ${course}`, "fail", `no folder at ${scan.folder}`, `mkdir -p "${scan.folder}", put the syllabus and course files in it`);
      else {
        const by: Record<string, number> = {};
        for (const x of scan.files) by[x.class] = (by[x.class] ?? 0) + 1;
        add(`course ${course}`, scan.files.length ? "ok" : "warn", `${scan.files.length} files: ${Object.entries(by).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`, scan.files.length ? undefined : "put the course's files in the folder");
        if (scan.files.length && !by.admin) add("syllabus", "warn", "no admin file (syllabus, schedule) found", "concepts are drafted from the syllabus: put it in an Admin/ folder");
        const units = await readdir(join(scan.folder, ".padsync", "units")).catch(() => []);
        add("processed", "ok", `${units.length} file${units.length === 1 ? "" : "s"} broken down on this Mac`);
      }
    }
  }

  // Canvas.
  const cv = cfg.canvas;
  if (!cv?.token) add("canvas", "warn", "not set up: files go in the course folder by hand", "pbpaste | node bridge/padsync-bridge.ts canvas --base https://canvas.nus.edu.sg --course CODE=<id>");
  else {
    try {
      const me = await f(`${cv.base}/api/v1/users/self`, { headers: { authorization: `Bearer ${cv.token}` } });
      if (!me.ok) throw new Error(`token refused (HTTP ${me.status})`);
      const id = course ? cv.courses[course] : undefined;
      if (course && !id) add("canvas", "warn", `signed in, but ${course} isn't linked`, `node bridge/padsync-bridge.ts canvas --course ${course}=<Canvas course id>`);
      else if (id) {
        const c = await f(`${cv.base}/api/v1/courses/${id}`, { headers: { authorization: `Bearer ${cv.token}` } });
        const name = c.ok ? ((await c.json()) as { name?: string }).name : null;
        add("canvas", c.ok ? "ok" : "fail", c.ok ? `${course} → ${name ?? id}` : `course ${id}: HTTP ${c.status}`, c.ok ? undefined : "check the course id (the number in its Canvas address)");
      } else add("canvas", "ok", `signed in; courses ${Object.keys(cv.courses).join(", ") || "none linked"}`);
    } catch (e) {
      add("canvas", "fail", (e as Error).message, "make a new access token in Canvas and run the canvas command with --new-token");
    }
  }

  // Panopto.
  const pp = cfg.panopto;
  const yt = version(pp?.ytdlpBin ?? "yt-dlp");
  if (!pp || !Object.keys(pp.courses).length) add("panopto", "warn", "not set up: recordings go in the course folder by hand", "node bridge/padsync-bridge.ts panopto --course CODE='<folder URL>' --browser chrome");
  else if (!yt) add("panopto", "fail", "yt-dlp not found", "brew install yt-dlp ffmpeg");
  else if (course && !pp.courses[course]) add("panopto", "warn", `yt-dlp ${yt}; ${course} isn't linked`, `node bridge/padsync-bridge.ts panopto --course ${course}='<folder URL>'`);
  else if (!opts.deep) add("panopto", "ok", `yt-dlp ${yt}; ${pp.cookies ? `cookies ${pp.cookies}` : pp.browser ? `${pp.browser}'s sign-in` : "no sign-in"} (add --deep to try listing)`);
  else {
    const urls = course ? pp.courses[course] : Object.values(pp.courses).flat();
    const r = await ytdlp(pp.ytdlpBin)(["--flat-playlist", "-J", ...authArgs(pp), urls[0]], {});
    let n = -1;
    try {
      n = ((JSON.parse(r.stdout) as { entries?: unknown[] }).entries ?? [1]).length;
    } catch {
      // not JSON: the error below says why
    }
    const refused = r.code !== 0 || (n === 0 && /Unable to download JSON metadata/.test(r.stderr));
    add("panopto", refused ? "fail" : "ok", refused ? explain(r.code !== 0 ? r.stderr : "ERROR: not signed in", pp) : `${n} recording${n === 1 ? "" : "s"} listed`, refused ? "sign in to Panopto in the browser (or export the cookies again)" : undefined);
  }

  // Google Calendar.
  const cal = cfg.calendar;
  if (cal === false) add("calendar", "warn", "turned off");
  else if (!cal) add("calendar", "warn", "not set up: course events don't reach your calendar", 'add "calendar": { "clientId", "clientSecret" } to bridge.json (docs/developer/10-courses-and-pipeline.md), then node bridge/padsync-bridge.ts calendar');
  else if (!cal.refreshToken) add("calendar", "fail", "not signed in", "node bridge/padsync-bridge.ts calendar");
  else {
    const res = await f("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cal.clientId, ...(cal.clientSecret ? { client_secret: cal.clientSecret } : {}), refresh_token: cal.refreshToken, grant_type: "refresh_token" }),
    }).catch(() => null);
    add("calendar", res?.ok ? "ok" : "fail", res?.ok ? `signed in, ${cal.calendarId ?? "primary"}` : "the sign-in expired", res?.ok ? undefined : "node bridge/padsync-bridge.ts calendar");
  }

  // Lectern.
  if (cfg.lectern === false) add("lectern", "warn", "turned off: recordings aren't added to the library");
  else {
    const lib = expand((cfg.lectern || {}).library ?? defaultLibrary());
    const writable = await access(lib, constants.W_OK).then(() => true, () => false);
    const cf = cloudflaredVersion((cfg.lectern || {}).cloudflaredBin);
    add("lectern", writable ? (cf ? "ok" : "warn") : "warn", `${lib}${writable ? "" : " (not made yet: made on the first recording)"}${cf ? "" : "; cloudflared not found, so the Lecture tab can't play from other devices"}`, cf ? undefined : "brew install cloudflared");
  }
  return out;
}

const MARK: Record<Status, string> = { ok: "✓", warn: "!", fail: "✗" };

export function report(checks: Check[]) {
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map((c) => `${MARK[c.status]} ${c.name.padEnd(width)}  ${c.detail}${c.fix ? `\n  ${" ".repeat(width)}  → ${c.fix}` : ""}`);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  lines.push("", fails ? `${fails} thing${fails === 1 ? "" : "s"} to fix before the pipeline can run${warns ? `, ${warns} optional` : ""}.` : warns ? `Ready. ${warns} optional thing${warns === 1 ? "" : "s"} not set up.` : "Ready.");
  return { text: lines.join("\n"), fails };
}
