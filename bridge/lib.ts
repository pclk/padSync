// padSync bridge internals. Pure helpers plus the agent runner; the CLI lives in padsync-bridge.ts.
// Runs on Node >= 22.18 with native TypeScript type stripping (no build step), so this file uses
// only erasable syntax.

import { spawn, spawnSync } from "node:child_process";
import { constants as fsc } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ACCOUNT_RE, type CatalogAccount } from "./catalog.ts";
import { EFFORTS } from "./model-efforts.ts";
import type { LecternConfig } from "./lectern.ts";
import type { SourcesConfig } from "./sources.ts";
import type { CalendarConfig } from "./calendar.ts";
import type { CanvasConfig } from "./canvas.ts";
import type { PanoptoConfig } from "./panopto.ts";
import type { RoomTicket } from "./room.ts";
import type { AccountUsage } from "./usage.ts";
import type { SubagentPref } from "./subagent-policy.ts";
import type { Subtask } from "./harness.ts";
import { HARNESS_SERVER } from "./harness-tools.ts";

export type Agent = "claude" | "codex" | "antigravity";
export const AGENTS: Agent[] = ["claude", "codex", "antigravity"];
/** A recorded voice message attached to a chat turn (src/lib/context.ts VOICE_PATH_RE). */
export const VOICE_PATH_RE = /^voice-message\.(?:m4a|webm|ogg|wav|mp3)$/;
/** Server-side cap on a job's answer (worker/src/api/jobs.ts). */
export const MAX_OUTPUT = 200_000;

/** Per-question agent settings chosen in padSync (worker/src/api/jobs.ts). */
export interface JobOptions {
  model?: string;
  effort?: string;
  webSearch?: boolean;
  /** The agent may write changed copies into out/. */
  allowEdits?: boolean;
  /** Claude also gets Bash, in Claude Code's sandbox. */
  allowCode?: boolean;
  /** Named login from the bridge catalog, such as "claude_work" or "codex_personal". */
  account?: string;
  /** A turn of dialogue mode: the question was spoken and the answer is read aloud. */
  dialogue?: boolean;
  /** The client supports a silent Markdown reference when the tutor chooses to include one. */
  dialogueVisual?: boolean;
  /** A chat turn padSync added with background sub-agents' answers (bridge/harness.ts). */
  followup?: boolean;
}

/** A file of the job's context bundle (src/lib/context.ts), or one the agent wrote to out/. */
export interface JobFile {
  path: string;
  mime: string;
  text?: string;
  base64?: string;
}

/** A large input declared by the job and fetched in base64 parts (src/lib/uploads.ts). */
export interface UploadSpec {
  path: string;
  mime: string;
  size: number;
  parts: number;
}

export interface ClaimedJob {
  id: string;
  /** Original queue time, unchanged when the same job is claimed again. */
  createdAt?: string;
  /** This run's lease (worker/src/api/jobs.ts claim); absent from Workers before leases. */
  claimId?: string;
  /** Highest pipeline step id the Worker retained from an earlier run. */
  lastStep?: number;
  /** Default "ask". "sources" scans a course folder (bridge/sources.ts) and runs no agent;
   *  "pipeline" processes a course's sources (bridge/pipeline.ts). */
  kind?: "ask" | "chat" | "sources" | "pipeline";
  thread?: { id?: string; agent: Agent; agent_session: {agent: Agent; sessionId: string; account?: string | null} | null };
  history?: {question:string;output:string}[];
  notebookId: string;
  sectionId: string | null;
  agent: Agent;
  question: string;
  options?: JobOptions;
  context: string;
  image: string | null;
  /** When present, the job's inputs; context and image are then ignored. */
  files?: JobFile[];
  /** Inputs too large for the claim response; fetch them with fetchUploads. */
  uploads?: UploadSpec[];
  /** Claims without a scope carry chat permissions, including pipeline claims from older Workers. */
  subagents?: { scope?: "pipeline"; pref: SubagentPref | null; disabled: Record<string, string[]> };
}

export function courseRequest(job: Pick<ClaimedJob, "question" | "kind" | "options" | "files" | "uploads">): "mac" | "browser" | undefined {
  if (job.kind !== "chat" || job.options?.dialogue || job.options?.followup) return;
  if (job.files?.some(f => f.mime.startsWith("audio/")) || job.uploads?.some(f => f.mime.startsWith("audio/"))) return;
  const command = /^\/courses?(?:\s+@(browser|mac))?\s+\S/i.exec(job.question.trim());
  if (command) return command[1]?.toLowerCase() === "browser" ? "browser" : "mac";
}

export interface BridgeConfig {
  server: string;
  token: string;
  agents?: Agent[];
  claudeBin?: string;
  codexBin?: string;
  antigravityBin?: string;
  /** Extra Codex logins besides the ~/.codex_* folders found automatically: account id → CODEX_HOME. */
  codexHomes?: Record<string, string>;
  /** Extra Antigravity logins besides the ~/.gemini_* folders found automatically: account id → GEMINI_HOME. */
  antigravityHomes?: Record<string, string>;
  /** Voice messages (bridge/speech.ts). `false` turns them off; `model` picks another Parakeet. */
  /** Voice: `model` hears you (Whisper or Parakeet), `voice` is the AI's Kokoro voice (false: none). */
  speech?: false | { uvBin?: string; model?: string; voice?: string | false };
  /** The lecture library for padSync's Lecture tab (bridge/lectern.ts). `false` turns it off. */
  lectern?: false | LecternConfig;
  /** Course folders for Update sources (bridge/sources.ts). `false` turns the scans and the pipeline off. */
  sources?: false | SourcesConfig;
  /** Course jobs (Update sources, the pipeline) run side by side, one per course, at most this many (default 3). */
  courseJobs?: number;
  /** Course events to Google Calendar (bridge/calendar.ts). `false` turns it off. */
  calendar?: false | CalendarConfig;
  /** Canvas downloads before each scan (bridge/canvas.ts). */
  canvas?: CanvasConfig;
  /** Panopto recordings downloaded before each scan (bridge/panopto.ts). */
  panopto?: PanoptoConfig;
  /**
   * A Claude login with no run for this long gets a tiny Haiku run for a fresh usage reading (bridge/usage.ts),
   * while padSync is in use. Default 60; 0 turns the probe off (readings then come only from real runs).
   */
  usageProbeMins?: number;
  /** Sub-agents running at once (bridge/harness.ts): per login (default 2) and on this Mac (default 4). */
  subagents?: { perAccount?: number; total?: number };
  /**
   * Tier 1 live voice (bridge/live-voice.ts): spoken turns on warm workers. `false` sends every turn
   * one-shot as before. Turns run on the chat's own model and effort; `claudeModel`, `codexModel` and
   * `effort` override them.
   */
  liveVoice?: false | { claudeModel?: string; codexModel?: string; effort?: string };
}

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------------------------
// Config: ~/.config/padsync/bridge.json, readable only by the user. Env vars override the file.

export function configPath(env: Env = process.env) {
  return env.PADSYNC_BRIDGE_CONFIG ?? join(homedir(), ".config", "padsync", "bridge.json");
}

export async function loadConfig(env: Env = process.env): Promise<BridgeConfig | null> {
  let file: Partial<BridgeConfig> = {};
  try {
    file = JSON.parse(await readFile(configPath(env), "utf8"));
  } catch {}
  // Empty env vars count as unset (launchd and shells often export them blank).
  const server = env.PADSYNC_SERVER || file.server;
  const token = env.PADSYNC_TOKEN || file.token;
  if (!server || !token) return null;
  return { ...file, server: normalizeServer(server), token };
}

export async function saveConfig(cfg: BridgeConfig, env: Env = process.env) {
  const path = configPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  await chmod(path, 0o600); // writeFile's mode only applies when creating the file
}

export function normalizeServer(url: string) {
  const u = new URL(url);
  if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) {
    throw new Error("server must use https (http is allowed only for localhost)");
  }
  return u.origin;
}

export function maskToken(token: string) {
  return token.length > 12 ? `${token.slice(0, 8)}…${token.slice(-4)}` : "****";
}

// ---------------------------------------------------------------------------------------------
// Job inputs

export function decodePngDataUrl(dataUrl: string): Buffer {
  const m = dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/);
  if (!m) throw new Error("job image is not a base64 PNG data URL");
  return Buffer.from(m[1], "base64");
}

// The bridge writes inputs to a private per-job directory (the agent's cwd) and the prompt names
// their absolute paths. A bundle prompt also carries the Markdown files and images inline, so the
// agent answers without spending tool round trips (seconds each) on opening them. File names are
// fixed, so nothing from the job ever becomes part of a path.

export const JOB_DIR_PREFIX = "padsync-job-";
export const IMAGE_FILE = "section.png";
export const CONTEXT_FILE = "context.md";

export const OUT_DIR = "out";

/**
 * The run's real time limit, for its prompt: an agent that knows it is stopped at a given minute can
 * plan to finish (and use the time it has) instead of being cut off mid-answer.
 */
export function runLimitNote(ms: number, now = new Date()) {
  const end = new Date(now.getTime() + ms);
  const hhmm = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
  return `Time: this run is stopped after ${Math.round(ms / 60_000)} minutes (at ${hhmm}, this Mac's time). Plan to finish well within that, and use the time you have rather than rushing.`;
}

/**
 * What an unattended pipeline step is told about reporting problems with the task itself; the bridge
 * reads `out/problems.md` afterwards and shows each line in the job's progress (problemLines).
 */
export const PROBLEMS_NOTE =
  "If something about the task itself is broken (a file it names is missing or unreadable, the instructions contradict each other or the material), add one line per problem to `out/problems.md` and still write your output as far as you can. Nobody can answer questions during this run; the student sees these lines.";

/** problems.md → at most 10 non-empty lines of at most 300 characters, list markers removed. */
export function problemLines(text: string) {
  return text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 10)
    .map((l) => (l.length > 300 ? `${l.slice(0, 299)}…` : l));
}
/** Same rule as the server (src/lib/context.ts BUNDLE_PATH_RE): one optional folder, no leading dot. */
export const BUNDLE_PATH_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** What may come back from out/ (worker/src/api/jobs.ts). */
export const MAX_RESULT_FILES = 20;
export const MAX_RESULT_BYTES = 2_000_000;

export interface JobDir {
  dir: string;
  /** Absolute paths of the inputs that exist for this job. */
  image?: string;
  context?: string;
  /** Bundle jobs: the input files (relative to dir) and the empty folder for changed copies. */
  files?: { path: string; mime: string }[];
  out?: string;
}

/** Resolves a bundle path inside `dir`, or throws: nothing from a job may land outside it. */
export function safeJoin(dir: string, path: string) {
  if (!BUNDLE_PATH_RE.test(path)) throw new Error(`unsafe file name in job: ${JSON.stringify(path.slice(0, 120))}`);
  const full = resolve(dir, path);
  const rel = relative(dir, full);
  if (!rel || rel.startsWith("..") || rel.split(sep).includes("..")) throw new Error(`file escapes the job folder: ${path}`);
  return full;
}

/** Creates a fresh 0700 directory under `root` holding the job's inputs. Removes it again on failure. */
export async function prepareJobDir(job: Pick<ClaimedJob, "image" | "context" | "files">, root: string = tmpdir()): Promise<JobDir> {
  // realpath: macOS tmpdir() is behind the /var -> /private/var symlink; give agents the real path.
  const dir = await realpath(await mkdtemp(join(root, JOB_DIR_PREFIX)));
  try {
    const out: JobDir = { dir };
    if (job.files?.length) {
      out.files = [];
      for (const f of job.files) {
        if (f.path.split("/")[0] === OUT_DIR) throw new Error("job inputs may not be in out/");
        const full = safeJoin(dir, f.path);
        await mkdir(dirname(full), { recursive: true, mode: 0o700 });
        const body = f.base64 !== undefined ? Buffer.from(f.base64, "base64") : (f.text ?? "");
        await writeFile(full, body, { mode: 0o600, flag: "wx" }); // wx: never overwrite or follow a link
        out.files.push({ path: f.path, mime: f.mime });
      }
      out.out = join(dir, OUT_DIR);
      await mkdir(out.out, { mode: 0o700 });
      return out;
    }
    if (job.image) {
      out.image = join(dir, IMAGE_FILE);
      await writeFile(out.image, decodePngDataUrl(job.image), { mode: 0o600, flag: "wx" });
    }
    if (job.context) {
      out.context = join(dir, CONTEXT_FILE);
      await writeFile(out.context, job.context, { mode: 0o600, flag: "wx" });
    }
    return out;
  } catch (e) {
    await removeJobDir(dir);
    throw e;
  }
}

/** Best-effort recursive delete; never throws (a failed cleanup must not take the bridge down). */
export async function removeJobDir(dir: string): Promise<boolean> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch {
    return false;
  }
}

/** Runs `fn` with the job's inputs on disk and always removes them afterwards, even if `fn` throws. */
export async function withJobDir<T>(job: Pick<ClaimedJob, "image" | "context" | "files">, fn: (d: JobDir) => Promise<T>, root?: string): Promise<T> {
  const d = await prepareJobDir(job, root);
  try {
    return await fn(d);
  } finally {
    await removeJobDir(d.dir);
  }
}

/**
 * Deletes job directories left behind by a bridge that was killed mid-job (SIGKILL, crash, power
 * loss). Only directories older than `maxAgeMs` go, so a second bridge's live job is never touched.
 */
export async function sweepStaleJobDirs(maxAgeMs: number, root: string = tmpdir(), now = Date.now()): Promise<number> {
  let removed = 0;
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(JOB_DIR_PREFIX)) continue;
    const path = join(root, name);
    const st = await lstat(path).catch(() => null);
    if (!st?.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
    if (await removeJobDir(path)) removed++;
  }
  return removed;
}

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown", ".markdown": "text/markdown", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf",
};
const isBinary = (mime: string) => mime.startsWith("image/") || mime === "application/pdf";

export interface CollectedFiles {
  files: JobFile[];
  /** Files left behind, with why. */
  skipped: string[];
}

/** True when `path` is a real directory (not a link) whose resolved path is exactly `expected`. */
async function isOwnDir(path: string, expected: string) {
  const st = await lstat(path).catch(() => null);
  return !!st?.isDirectory() && (await realpath(path).catch(() => "")) === expected;
}

/**
 * Reads what the agent wrote to out/: regular files only (symlinks are not followed, and out/ or a
 * subfolder replaced by a link is refused), at most one folder deep, safe names, text that is valid
 * UTF-8, within the count and size caps. Each file is opened with O_NOFOLLOW and must be the same
 * inode that was listed, so swapping an entry between listing and reading doesn't redirect it.
 */
export async function collectOutFiles(outDir: string): Promise<CollectedFiles> {
  const files: JobFile[] = [];
  const skipped: string[] = [];
  let total = 0;
  const root = await realpath(dirname(outDir)).then((d) => join(d, basename(outDir))).catch(() => "");
  if (!(await lstat(outDir).catch(() => null))) return { files, skipped };
  if (!root || !(await isOwnDir(outDir, root))) return { files, skipped: ["out/ (not a folder inside the job folder)"] };
  const visit = async (rel: string, depth: number) => {
    if (!(await isOwnDir(join(outDir, rel), rel ? join(root, rel) : root))) {
      skipped.push(`${rel}/ (not a folder inside the job folder)`);
      return;
    }
    const names = (await readdir(join(outDir, rel)).catch(() => [] as string[])).sort();
    // Files before folders: the main result (padsync.json, notebook.json) must not lose the size
    // budget to a folder of figures that happens to sort first.
    const entries = (await Promise.all(names.map(async (name) => ({ name, st: await lstat(join(outDir, rel ? `${rel}/${name}` : name)).catch(() => null) })))).sort(
      (a, b) => Number(!!a.st?.isDirectory()) - Number(!!b.st?.isDirectory()),
    );
    for (const { name, st } of entries) {
      const path = rel ? `${rel}/${name}` : name;
      if (!st) continue;
      if (st.isDirectory()) {
        if (depth === 0 && BUNDLE_PATH_RE.test(name)) await visit(path, 1);
        else skipped.push(`${path}/ (folders can be one level deep)`);
        continue;
      }
      if (!st.isFile()) {
        skipped.push(`${path} (not a regular file)`);
        continue;
      }
      if (!BUNDLE_PATH_RE.test(path)) {
        skipped.push(`${path} (unsupported file name)`);
        continue;
      }
      if (files.length >= MAX_RESULT_FILES) {
        skipped.push(`${path} (more than ${MAX_RESULT_FILES} files)`);
        continue;
      }
      // Cheap size check before reading: base64 grows by 4/3.
      if (total + st.size > MAX_RESULT_BYTES) {
        skipped.push(`${path} (over the ${MAX_RESULT_BYTES / 1_000_000} MB total)`);
        continue;
      }
      const mime = MIME_BY_EXT[extname(name).toLowerCase()] ?? "text/plain";
      const buf = await readNoFollow(join(outDir, path), st.ino, st.dev, MAX_RESULT_BYTES - total);
      if (!buf) {
        skipped.push(`${path} (changed while being read)`);
        continue;
      }
      let file: JobFile;
      if (isBinary(mime)) file = { path, mime, base64: buf.toString("base64") };
      else {
        try {
          file = { path, mime, text: new TextDecoder("utf-8", { fatal: true }).decode(buf) };
        } catch {
          skipped.push(`${path} (binary file)`);
          continue;
        }
      }
      // As padSync counts it (src/lib/bundle.ts fileBytes): base64 length, or the text's UTF-8 length as JSON.
      const size = file.base64 != null ? file.base64.length : Buffer.byteLength(JSON.stringify(file.text));
      if (total + size > MAX_RESULT_BYTES) {
        skipped.push(`${path} (over the ${MAX_RESULT_BYTES / 1_000_000} MB total)`);
        continue;
      }
      total += size;
      files.push(file);
    }
  };
  await visit("", 0);
  return { files, skipped };
}

/** Reads a file without following a final symlink, only if it is still the listed inode and fits. */
async function readNoFollow(path: string, ino: number, dev: number, maxBytes: number): Promise<Buffer | null> {
  const fh = await open(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK).catch(() => null);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.ino !== ino || st.dev !== dev || st.size > maxBytes) return null;
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/** Images Codex gets attached with --image (it cannot view a file it was only told about). */
export function attachedImages(files: JobDir["files"]): string[] {
  return (files ?? []).filter((f) => f.mime === "image/png" || f.mime === "image/jpeg").map((f) => f.path).slice(0, 8);
}

const FILE_ROLES: [RegExp, string][] = [
  [/^README\.md$/, "what each file is and how to return changes; read it first"],
  [/^reading\.md$/, "the book I'm reading, where I am in it (no spoilers past it), and how to help"],
  [/^notebook\.md$/, "the chosen sections: printed content, my typed notes, and possibly reference solutions I have NOT seen"],
  [/^notebook\.json$/, "the same sections in padSync's format, with ids"],
  [/^selection\.md$/, "the part of the notebook I selected"],
  [/^selection\.png$/, "an image of the selected area, with my handwriting"],
  [/^renders\//, "a render of a section: printed content plus my handwriting"],
  [/^assets\//, "an image embedded in a section"],
];

/** Most text a bundle prompt carries inline; files past it are only named. */
export const INLINE_TEXT_CHARS = 100_000;

/** The Markdown files of a bundle that go into the prompt (notebook.json repeats notebook.md). */
export function inlineTexts(files: JobFile[] = []): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  let total = 0;
  for (const f of files) {
    if (f.mime !== "text/markdown" || f.text === undefined || total + f.text.length > INLINE_TEXT_CHARS) continue;
    total += f.text.length;
    out.push({ path: f.path, text: f.text });
  }
  return out;
}

/**
 * How answers may use colour (src/lib/markdown.ts renders each of these; anything else shows as
 * typed). Colour is for meaning, used the same way through an answer, never decoration.
 */
export const COLOR_GUIDE = [
  "- Use colour to make the explanation clearer, the way a good teacher uses coloured chalk: give each key quantity, term or step its own colour and keep it the same everywhere it appears (prose, equations, diagrams), so I can follow it through the working. Colour a few things that matter, not whole paragraphs.",
  "  - Coloured text: `[text]{.blue}`. Highlighter behind text: `[text]{.hl-yellow}`. Markdown and $maths$ work inside the brackets.",
  "  - Coloured maths: `\\red{...}`, `\\blue{...}` and so on, inside $...$ or $$...$$ (e.g. $\\blue{F} = m\\red{a}$). Don't use \\color or \\textcolor.",
  "  - Colours: red, orange, yellow, green, teal, blue, purple, pink, gray. They adapt to light and dark mode by themselves.",
  "  - A callout box for something to remember, on its own lines: `:::key Optional title`, then the content, then `:::`. Kinds: note, key (the key idea), definition, tip, example, warn (a trap to watch for), mistake (an error in my work or a common one).",
].join("\n");

/** Interactive pages in a chat answer (src/lib/widget.ts runs them). */
export const INTERACTIVE_GUIDE = [
  "- When something is easier to understand by playing with it (a parameter to vary, a process to step through, a graph to explore, a quick self-check quiz), you may add a small interactive page: a fenced code block opened with a line like ```` ```interactive Projectile range ```` (the word interactive, then a short title) and closed with ```` ``` ````. Use it when it genuinely helps understanding, not for every answer, and still explain the point in words.",
  "  - Write only the page's body: HTML, a <style> and a <script>. It runs in a sandboxed frame about as wide as the chat (assume 320–700 px, so let it wrap), with no network access and no storage; libraries may be loaded with <script src> from cdn.jsdelivr.net, cdnjs.cloudflare.com or unpkg.com (pinned versions). Plain JS with <canvas> or inline <svg> is usually enough.",
  "  - Style it with the provided CSS variables so it matches light and dark mode: --fg, --muted, --border, --surface, --surface-2, --accent, --on-accent, and the palette --red, --orange, --yellow, --green, --teal, --blue, --purple, --pink, --gray (the same colours as the text colours above, so the colour of a quantity in the page matches the answer). Buttons, sliders and inputs are already styled; `class=\"primary\"` makes an accent button. The background is transparent: don't set one on body.",
  "  - Keep it self-contained and small (well under 300 lines), label its controls, show the current values, and make it work straight away with sensible defaults.",
].join("\n");

/**
 * Prompt for a bundle job: names every file by absolute path and includes the `inline` texts. The
 * images from attachedImages travel with the message (Codex --image, Claude stream-json input).
 */
export function buildBundlePrompt(question: string, d: Pick<JobDir, "dir" | "files" | "out">, agent: Agent, options: JobOptions = {}, inline: { path: string; text: string }[] = []) {
  const attached = new Set(attachedImages(d.files));
  const included = new Set(inline.map((f) => f.path));
  const list = (d.files ?? []).map((f) => {
    const role = FILE_ROLES.find(([re]) => re.test(f.path))?.[1] ?? "input";
    return "- `" + join(d.dir, f.path) + "`: " + role + (attached.has(f.path) ? " (attached to this message)" : included.has(f.path) ? " (included below)" : "");
  });
  const edits = options.allowEdits && d.out;
  if (options.dialogue) return dialoguePrompt(question, list, d.dir, attached.size + included.size > 0, inline, options.dialogueVisual);
  // A book in reading mode (src/lib/reading.ts): reading.md sets the role instead.
  const reading = (d.files ?? []).some((f) => f.path === "reading.md");
  const guidelines = [
    "Guidelines:",
    "- Answer the question directly and refer to specific parts of my work.",
    "- If a reference solution is provided, use it to check me, but do not reveal it in full unless I ask for the solution. Point to the first mistake and give a hint instead.",
    "- Format with Markdown; write maths in LaTeX using $...$ and $$...$$.",
    COLOR_GUIDE,
    INTERACTIVE_GUIDE,
    edits
      ? "- If my request needs changes to the material, do not edit the files in place: write changed copies to `" + d.out + "/` under the same relative path (e.g. `" + d.out + "/notebook.json`, keeping each section's id). Put any other files you make there too, and say in your answer what you wrote. Write nothing outside that folder."
      : "- Do not create or modify any files.",
    options.allowCode && agent === "claude" ? "- You may run code (e.g. to check a calculation) with Bash in this folder." : null,
  ]
    .filter(Boolean)
    .join("\n");
  // Static prefix first (role, guidelines, sorted inline files) so the per-job temp path `d.dir`
  // at the tail doesn't bust the provider's prompt cache across turns.
  const sortedInline = [...inline].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return [
    reading
      ? "You are my reading companion in padSync: I'm reading a book on my iPad and writing notes beside it. `reading.md` says where I am and how to help; follow it, above all about spoilers."
      : "You are helping me (a university student) with work from my iPad notebook in padSync.",
    guidelines,
    ...sortedInline.map((f) => `<file path="${f.path}">\n${f.text.replace(/<\/file>/g, "<\\/file>")}\n</file>`),
    `The material is in files in your working directory \`${d.dir}\`:\n${list.join("\n")}\n` +
      (attached.size || included.size
        ? "The files marked as attached or included are already in this message: answer from them directly, without opening them again. Use your file tools only for the others, and only if you need them."
        : "Use your file tools to read what you need before answering. The files are not repeated in this message."),
    `My question:\n${question}`,
  ].join("\n\n");
}

/**
 * A turn of dialogue mode (src/lib/dialogue.ts): I'm talking while I write, my words come from
 * speech recognition and the reply is read aloud. The AI is a study partner who makes me explain
 * (the Feynman technique), not a lecturer: it points to the sources on the page and never
 * replaces them with its own explanation.
 */
export const DIALOGUE_GUIDE = [
  "This is a spoken dialogue. I am writing on my iPad while I talk; my words come from speech recognition (expect small transcription errors), and the spoken part of your reply will be read aloud to me.",
  "How to reply:",
  "- For the spoken part, speak, don't write: one to four short sentences of plain conversational English. No Markdown, lists, headings, tables, code or LaTeX; say any maths in words.",
  "- Open with a few words that answer or respond to what I said directly (they are read aloud while you write the rest), not filler like 'Great question'.",
  "- If you need to search or look something up, just do it: padSync tells me you're searching, so don't announce it.",
  "- Ask before you tell when I have the foundation: ask one question at a time that probes the gap, the 'why', or a word I used without explaining.",
  "- When I'm missing a prerequisite, stuck, or ask you to walk me through it, explain one clear step grounded in the page, then immediately hand the floor back with a focused check question.",
  "- Never give generic praise. When I get something right, acknowledge the exact move I got right, then push one step further or connect it to another concept on the page.",
  "- If I say I'm satisfied or want to move on, accept it, and name in one sentence any gap you noticed.",
].join("\n");

/** Inline files that change between turns on the same page: they go in a spoken turn's dynamic tail. */
export const DYNAMIC_INLINE = new Set(["study.md"]);

const fileBlock = (f: { path: string; text: string }) => `<file path="${f.path}">\n${f.text.replace(/<\/file>/g, "<\\/file>")}\n</file>`;
const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** A spoken turn's prompt: a static prefix and the turn's dynamic tail. */
export interface DialogueParts {
  /**
   * Byte-identical for every turn on the same page: the role, DIALOGUE_GUIDE, then the page's
   * static files (notebook.md and the like, sorted by path). No timestamps, temp paths or counters,
   * so the provider's prompt cache (and a warm voice worker, bridge/voice-pool.ts) keeps it.
   */
  prefix: string;
  /** What changes each turn: where the files are, study.md, notes for this turn, and what I said, last. */
  tail: string;
}

/**
 * The parts of a spoken turn, in cache order: (1) role + DIALOGUE_GUIDE, (2) the page's static
 * text; then the dynamic tail (3) file list with the job folder, study.md, `notes`, and the words.
 * MCP tool definitions come before all of it in the CLI's own system prompt, listed sorted
 * (harness-tools.ts sortedTools).
 */
export function dialogueParts(question: string, inline: { path: string; text: string }[], o: { visual?: boolean; list?: string[]; dir?: string; inlined?: boolean; notes?: string[] } = {}): DialogueParts {
  const fixed = inline.filter((f) => !DYNAMIC_INLINE.has(f.path)).sort(byPath);
  const moving = inline.filter((f) => DYNAMIC_INLINE.has(f.path)).sort(byPath);
  const prefix = [
    "You are my study partner for a page of my iPad notebook in padSync.",
    DIALOGUE_GUIDE,
    "- Do not create or modify any files.",
    ...fixed.map(fileBlock),
  ].join("\n\n");
  const tail = [
    o.list && o.dir
      ? `The page and my work are in files in \`${o.dir}\`:\n${o.list.join("\n")}\n` +
        (o.inlined ? "The files marked as attached or included are already in this conversation; don't open them again." : "Read what you need with your file tools before answering.")
      : null,
    ...moving.map(fileBlock),
    o.visual
      ? [
          "Decide for this turn whether a silent visual reference would help. Never ask me to choose a format or announce your decision.",
          "Start immediately with the short spoken reply, without a label. Default to voice only for Feynman practice, recall, quick checks, and conversational follow-ups. For voice only, stop after speaking with no separator.",
          "Add a reference only when seeing something adds value, such as a formula, a comparison table, or steps of a worked example. Respect explicit requests to show something or keep it spoken. Never give away an answer I am trying to recall.",
          "If including a reference, point to a specific named step or example aloud when useful. Then put exactly --- on a line by itself, followed by a short Markdown heading and a compact reference using the same labels. Complement the narration without repeating it.",
        ].join("\n")
      : "This turn is voice only. Give just the spoken reply, without a visual reference or separator.",
    ...(o.notes ?? []),
    `What I just said:\n${question}`,
  ].filter((x): x is string => !!x).join("\n\n");
  return { prefix, tail };
}

function dialoguePrompt(question: string, list: string[], dir: string, inlined: boolean, inline: { path: string; text: string }[], visual?: boolean) {
  const { prefix, tail } = dialogueParts(question, inline, { list, dir, inlined, visual });
  return `${prefix}\n\n${tail}`;
}

export function buildAgentPrompt(question: string, files: Omit<JobDir, "dir">, agent: Agent = "claude") {
  // Codex gets the image attached with --image, so it must not open the file a second time.
  const imageAttached = agent === "codex";
  const lines = [
    files.image
      ? imageAttached
        ? "- The attached image (also at `" + files.image + "`): a render of the section, the printed question plus my handwriting."
        : "- `" + files.image + "`: a render of the section, the printed question plus my handwriting."
      : null,
    files.context ? "- `" + files.context + "`: the question's source text, my typed notes, and possibly a reference solution I have NOT seen." : null,
  ].filter(Boolean);
  const how = imageAttached
    ? files.context
      ? "Read the text file before answering; the image is already attached, so don't open it again."
      : "Look at the attached image before answering."
    : "Open them with your Read tool before answering.";
  return [
    "You are helping me (a university student) with work I wrote by hand on my iPad in padSync.",
    lines.length ? `My work is in these files:\n${lines.join("\n")}\n${how}` : "",
    `My question:\n${question}`,
    [
      "Guidelines:",
      "- Answer the question directly and refer to specific lines of my working.",
      "- If a reference solution is provided, use it to check me, but do not reveal it in full unless I ask for the solution. Point to the first mistake and give a hint instead.",
      "- Format with Markdown; write maths in LaTeX using $...$ and $$...$$.",
      COLOR_GUIDE,
      "- Do not create or modify any files.",
    ].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Agent output parsing. Both CLIs emit one JSON object per line.

export interface AgentUpdate {
  /** A finished block of text, appended to the visible answer (it replaces the block's deltas). */
  text?: string;
  /** More of the text block being written (Claude with --include-partial-messages). */
  delta?: string;
  /** A finished block of thinking (a summary), which replaces its deltas. */
  thinking?: string;
  /** More of the thinking block being written. */
  thinkingDelta?: string;
  /** The agent started using a tool, so the answer text before it was a preamble: it moves to thinking. */
  tool?: boolean;
  /** Which tool, as the CLI names it (WebSearch, web_search, Read…), when it says. */
  toolName?: string;
  /** The answer is complete; the CLI may still be saving its session before it exits. */
  complete?: boolean;
  /** Authoritative final answer (replaces streamed text). */
  final?: string;
  /** Fatal error reported by the agent. */
  error?: string;
}

/** `claude -p --output-format stream-json --verbose` */
export function parseClaudeLine(line: string): AgentUpdate | null {
  const ev = safeJson(line);
  if (!ev) return null;
  if (ev.type === "stream_event") {
    const e = ev.event;
    if (!e) return null;
    if (e.type === "content_block_delta") {
      const d = e.delta;
      if (d?.type === "text_delta" && typeof d.text === "string" && d.text) return { delta: d.text };
      if (d?.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) return { thinkingDelta: d.thinking };
      return null;
    }
    if (e.type === "content_block_start" && (e.content_block?.type === "tool_use" || e.content_block?.type === "server_tool_use"))
      return { tool: true, ...(typeof e.content_block.name === "string" ? { toolName: e.content_block.name } : {}) };
    return null;
  }
  if (ev.type === "assistant") {
    const blocks: { type?: string; text?: string; thinking?: string; name?: unknown }[] = ev.message?.content ?? [];
    let text = "";
    let thinking = "";
    let usedTool = false;
    let toolName: string | undefined;
    for (let i = 0; i < blocks.length; i++) {
      const c = blocks[i];
      if (!c) continue;
      if (c.type === "text" && c.text) text += c.text;
      else if (c.type === "thinking" && c.thinking) thinking = thinking ? `${thinking}\n\n${c.thinking}` : c.thinking;
      else if (!usedTool && c.type === "tool_use") {
        usedTool = true;
        if (typeof c.name === "string") toolName = c.name;
      }
    }
    if (!thinking && !text && !usedTool) return null;
    const u: AgentUpdate = {};
    if (thinking) u.thinking = thinking;
    if (text) u.text = text;
    if (usedTool) {
      u.tool = true;
      if (toolName !== undefined) u.toolName = toolName;
    }
    return u;
  }
  if (ev.type === "result") {
    if (ev.is_error || (typeof ev.subtype === "string" && ev.subtype !== "success")) {
      return { error: typeof ev.result === "string" && ev.result ? ev.result : `Claude Code stopped: ${ev.subtype ?? "error"}` };
    }
    return typeof ev.result === "string" ? { final: ev.result, complete: true } : { complete: true };
  }
  return null;
}

const CODEX_TOOL_ITEMS = new Set(["command_execution", "mcp_tool_call", "web_search", "file_change"]);

/** `codex exec --json` */
export function parseCodexLine(line: string): AgentUpdate | null {
  const ev = safeJson(line);
  if (!ev) return null;
  if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
    return { text: ev.item.text };
  }
  // Reasoning summaries (model_reasoning_summary="detailed"), each finished section at a time.
  if (ev.type === "item.completed" && ev.item?.type === "reasoning" && typeof ev.item.text === "string" && ev.item.text) {
    return { thinking: ev.item.text };
  }
  if ((ev.type === "item.started" || ev.type === "item.completed") && CODEX_TOOL_ITEMS.has(ev.item?.type)) return { tool: true, toolName: ev.item.type };
  // item.completed with item.type "error" is a non-fatal warning (e.g. config notices).
  if (ev.type === "turn.completed") return { complete: true };
  if (ev.type === "turn.failed") return { error: ev.error?.message ?? "Codex turn failed" };
  if (ev.type === "error") return { error: ev.message ?? "Codex error" };
  return null;
}

/** `agy --output-format stream-json --print <prompt>` */
export function parseAntigravityLine(line: string): AgentUpdate | null {
  const ev = safeJson(line);
  if (!ev) return null;
  if (ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object") {
    const su = ev.step_update as Record<string, unknown>;
    if (typeof su.thinking_delta === "string" && su.thinking_delta) return { thinkingDelta: su.thinking_delta };
    if (typeof su.text_delta === "string" && su.text_delta) return { delta: su.text_delta };
    if (su.step_type === "tool_use" || su.step_type === "tool_call" || typeof su.tool_name === "string") return { tool: true, ...(typeof su.tool_name === "string" ? { toolName: su.tool_name } : {}) };
    return null;
  }
  if (ev.event === "result" && ev.result && typeof ev.result === "object") {
    const r = ev.result as Record<string, unknown>;
    if (r.status === "ERROR" || (typeof r.error === "string" && r.error)) {
      return { error: typeof r.error === "string" && r.error ? r.error : "Antigravity error" };
    }
    const final = typeof r.response === "string" ? r.response : undefined;
    return final !== undefined ? { final, complete: true } : { complete: true };
  }
  if (ev.event === "error" || ev.type === "error") {
    return { error: (typeof ev.error === "string" ? ev.error : ev.error?.message) ?? ev.message ?? "Antigravity error" };
  }
  return null;
}

function safeJson(line: string) {
  if (!line) return null;
  const t = line.charCodeAt(0) === 123 ? line : line.trim();
  if (t.charCodeAt(0) !== 123) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Running an agent

export interface AgentCommand {
  bin: string;
  args: string[];
  parse: (line: string) => AgentUpdate | null;
  /** File the agent writes its final message to, if any (relative to cwd). */
  finalFile?: string;
  /** Images (relative to cwd) sent inside the prompt message: Claude's stream-json input. */
  inlineImages?: string[];
  /** Flag that passes the prompt as an argument (e.g. "--print" for agy) instead of stdin. */
  promptFlag?: string;
  /** The prompt goes in as a stream-json message (Claude --input-format stream-json), which it waits for. */
  streamInput?: boolean;
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/;

/**
 * A spoken dialogue turn's effort, over the chat's: the reply is a few spoken sentences, and every
 * second of thinking is a second of silence before the voice (docs/developer/09-chat-and-voice.md). A chat
 * left at medium took 4-11 s to its first words; typed turns in it keep the chat's effort.
 */
export const DIALOGUE_EFFORT = "low";

/** Drops anything the agent's CLI would not accept, so a bad option falls back to its default. */
export function cleanOptions(agent: Agent, o: JobOptions = {}): JobOptions {
  const effort = (agent === "claude" || agent === "antigravity") && o.effort === "ultra" ? "max" : o.effort;
  return {
    model: typeof o.model === "string" && MODEL_RE.test(o.model) ? o.model : undefined,
    effort: o.dialogue === true ? DIALOGUE_EFFORT : effort && EFFORTS[agent].includes(effort) ? effort : undefined,
    webSearch: o.webSearch === true,
    allowEdits: o.allowEdits === true,
    allowCode: o.allowEdits === true && o.allowCode === true,
    account: typeof o.account === "string" && ACCOUNT_RE.test(o.account) ? o.account : undefined,
    ...(o.dialogue === true ? { dialogue: true } : {}),
    ...(o.dialogue === true && o.dialogueVisual === true ? { dialogueVisual: true } : {}),
  };
}

/** Claude Code's own sandbox for Bash (Seatbelt on macOS): commands can't write outside the cwd. */
export const CLAUDE_SANDBOX_SETTINGS = JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } });

/**
 * `images`: true for a legacy job's section.png, or the relative paths Codex should get attached.
 * Edits stay inside the job folder: Claude via acceptEdits (cwd only), Codex via workspace-write.
 */
/**
 * Whether this Claude Code accepts --thinking-display (undocumented, so it may go away). --version
 * ignores unknown flags, but a known one still checks its value: a bad value is refused and the
 * allowed choices listed.
 */
export function claudeThinkingSupported(bin = "claude"): boolean {
  const r = spawnSync(bin, ["--thinking-display", "padsync-probe", "--version"], { encoding: "utf8", timeout: 15_000 });
  return /summarized/.test(`${r.stderr ?? ""}${r.stdout ?? ""}`);
}

/** Where a lead model's harness tools are served (bridge/harness.ts): its MCP server passes calls there. */
export interface HarnessLink {
  studyTools?: string[];
  url: string;
  token: string;
}

/** The harness's MCP server (bridge/harness-mcp.ts), started by the lead's CLI with the bridge's own node. */
export const HARNESS_MCP_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "harness-mcp.ts");
/** How long a lead's CLI lets one harness call run: a wait blocks up to 240 s. */
export const HARNESS_TOOL_TIMEOUT_S = 330;

function harnessServer(h: HarnessLink) {
  return { command: process.execPath, args: [HARNESS_MCP_SCRIPT], env: { PADSYNC_HARNESS_URL: h.url, PADSYNC_HARNESS_TOKEN: h.token, ...(h.studyTools?.length ? { PADSYNC_STUDY_TOOLS: h.studyTools.join(",") } : {}) } };
}

/**
 * Antigravity has no per-run MCP flag, but reads a workspace's `.agents/mcp_config.json`: the lead's
 * job folder gets one naming the harness server, so the user's own Antigravity setup is untouched.
 */
export async function harnessWorkspace(dir: string, h: HarnessLink) {
  await mkdir(join(dir, ".agents"), { recursive: true });
  await writeFile(join(dir, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { [HARNESS_SERVER]: harnessServer(h) } }), { mode: 0o600 });
}

/** `claudeThinking`: pass --thinking-display summarized (see claudeThinkingSupported). `harness`: give the lead the sub-agent tools. */
export function agentCommand(
  agent: Agent,
  cfg: Pick<BridgeConfig, "claudeBin" | "codexBin" | "antigravityBin"> & { claudeThinking?: boolean; lean?: boolean; noTools?: boolean; systemPrompt?: string },
  images: boolean | string[],
  options?: JobOptions,
  harness?: HarnessLink,
): AgentCommand {
  const o = cleanOptions(agent, options);
  if (agent === "antigravity") {
    return {
      bin: cfg.antigravityBin ?? "agy",
      args: [
        "--output-format", "stream-json",
        "--disable-slash-commands",
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(o.allowEdits ? ["--mode", "accept-edits"] : ["--sandbox"]),
        // The harness server comes from the job folder's .agents/mcp_config.json (harnessWorkspace);
        // print mode can't ask, so its tools are allowed for this run only, never saved.
        ...(harness ? ["--settings", JSON.stringify({ permissions: { allow: [`mcp(${HARNESS_SERVER}/*)`] } })] : []),
      ],
      promptFlag: "--print",
      parse: parseAntigravityLine,
    };
  }
  if (agent === "claude") {
    const noTools = cfg.noTools === true && !harness;
    const web = o.webSearch ? ["WebSearch", "WebFetch"] : [];
    const edit = o.allowEdits ? ["Write", "Edit"] : [];
    const code = o.allowCode ? ["Bash"] : [];
    const tools = noTools ? [] : ["Read", ...(o.allowEdits ? ["Glob", "Grep"] : []), ...edit, ...code, ...web];
    // Write/Edit are available but not pre-approved: acceptEdits approves them inside the cwd only,
    // and anything outside would need a prompt, which print mode denies.
    const allowed = [...tools.filter((t) => !edit.includes(t)), ...(harness ? [`mcp__${HARNESS_SERVER}`] : [])];
    const denied = noTools ? [] : ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"].filter((t) => !tools.includes(t));
    const inline = Array.isArray(images) ? images : [];
    return {
      bin: cfg.claudeBin ?? "claude",
      // Restrict built-in tools and ignore ambient MCP servers. Prompt arrives on stdin.
      args: [
        // Partial messages stream the answer as it is written, not a whole message at a time.
        "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        // Images ride in the message; a dialogue turn's CLI starts before its words are known and
        // waits for them, which only stream-json input does (plain stdin gives up after a few seconds).
        ...(inline.length || o.dialogue ? ["--input-format", "stream-json"] : []),
        // Thinking otherwise arrives empty (only a token count); summaries show the reasoning.
        ...(cfg.claudeThinking ? ["--thinking-display", "summarized"] : []),
        ...(cfg.lean ? ["--setting-sources", "", "--no-session-persistence"] : []),
        ...(cfg.systemPrompt ? ["--system-prompt", cfg.systemPrompt] : []),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(!noTools && o.allowEdits ? ["--permission-mode", "acceptEdits"] : []),
        ...(!noTools && o.allowCode ? ["--settings", CLAUDE_SANDBOX_SETTINGS] : []),
        "--tools", tools.join(","), "--strict-mcp-config",
        ...(harness ? ["--mcp-config", JSON.stringify({ mcpServers: { [HARNESS_SERVER]: { type: "stdio", ...harnessServer(harness) } } })] : []),
        ...(allowed.length ? ["--allowedTools", ...allowed] : []),
        ...(denied.length ? ["--disallowedTools", ...denied] : []),
      ],
      parse: parseClaudeLine,
      ...(inline.length || o.dialogue ? { streamInput: true } : {}),
      ...(inline.length ? { inlineImages: inline } : {}),
    };
  }
  // --search is a top-level codex flag, so it goes before `exec`.
  const direct = cfg.noTools === true && !harness;
  const sandbox = o.allowEdits && !direct ? "workspace-write" : "read-only";
  // --ignore-user-config: the job runs without the user's plugins, MCP servers and notify hooks
  // (about a second of start-up); auth still comes from CODEX_HOME, and the model is passed below.
  const args = [...(o.webSearch ? ["--search"] : []), "exec", "--ignore-user-config", "--json", "--skip-git-repo-check", "--sandbox", sandbox, "--output-last-message", "final.md"];
  if (direct) args.push("--ephemeral", "--disable", "shell_tool", "--disable", "unified_exec");
  if (o.model) args.push("--model", o.model);
  if (o.effort) args.push("-c", `model_reasoning_effort="${o.effort}"`);
  // Reasoning summaries come through as "reasoning" items (Codex ignores config keys it doesn't know).
  // A spoken turn has no use for them, and writing them held the answer back 0.2-1 s.
  if (o.dialogue || direct) args.push("-c", 'model_reasoning_summary="none"');
  else args.push("-c", 'model_reasoning_summary="detailed"', "-c", "hide_agent_reasoning=false");
  if (harness) {
    // Passed as config overrides, which apply even with --ignore-user-config (values are TOML).
    const srv = harnessServer(harness);
    const key = `mcp_servers.${HARNESS_SERVER}`;
    args.push(
      "-c", `${key}.command=${JSON.stringify(srv.command)}`,
      "-c", `${key}.args=${JSON.stringify(srv.args)}`,
      "-c", `${key}.env={${Object.entries(srv.env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(",")}}`,
      "-c", `${key}.tool_timeout_sec=${HARNESS_TOOL_TIMEOUT_S}`,
      // `codex exec` never asks, so a tool that needs approval fails: these are padSync's own.
      "-c", `${key}.default_tools_approval_mode="approve"`,
    );
  }
  for (const img of images === true ? [IMAGE_FILE] : images || []) args.push("--image", img);
  return { bin: cfg.codexBin ?? "codex", args, parse: parseCodexLine, finalFile: "final.md" };
}

export interface RunOptions {
  cwd: string;
  /**
   * Still to come (a voice turn's words, transcribing): a CLI that reads its prompt from stdin is
   * started now and given it when it comes, so its start-up runs beside the transcription.
   */
  prompt: string | Promise<string>;
  command: AgentCommand;
  timeoutMs: number;
  onText: (fullText: string) => void;
  /** The thinking so far: summaries, and answer text that turned out to precede a tool. */
  onThinking?: (fullThinking: string) => void;
  /** The agent's first line of output: it has started up (latency traces). */
  onFirstLine?: () => void;
  /** The prompt went to the CLI (latency traces). */
  onPromptSent?: () => void;
  /** The agent began using a tool (its name, when the CLI says): dialogue tells you it's searching. */
  onTool?: (name: string) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Every line the CLI prints, before it is parsed (bridge/usage.ts reads Claude's rate limits from them). */
  onLine?: (line: string) => void;
}

export interface RunResult {
  status: "done" | "error" | "cancelled";
  output: string;
  thinking?: string;
  error?: string;
  sessionId?: string;
}

/** Server-side cap on a job's thinking (worker/src/api/jobs.ts). */
export const MAX_THINKING = 100_000;

/** The agent inherits the user's environment minus padSync's own credentials. */
export function agentEnv(env: Env = process.env): Env {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("PADSYNC_")));
}

/** The API's limit is 5 MB of base64 per image; a bigger one stays on disk for the Read tool. */
export const MAX_INLINE_IMAGE = 3_700_000;

/** The prompt for stdin: plain text, or one stream-json user message carrying `images` too. */
export async function agentInput(cwd: string, prompt: string, images: string[] = [], stream = images.length > 0): Promise<string> {
  if (!images.length && !stream) return prompt;
  const content: unknown[] = [];
  const left: string[] = [];
  for (const path of images) {
    const data = await readFile(safeJoin(cwd, path)).catch(() => null);
    if (!data || data.length > MAX_INLINE_IMAGE) {
      left.push(path);
      continue;
    }
    content.push({ type: "image", source: { type: "base64", media_type: MIME_BY_EXT[extname(path).toLowerCase()] ?? "image/png", data: data.toString("base64") } });
  }
  const note = left.length ? `\n\n(Not attached after all, open with your file tools: ${left.map((p) => "`" + join(cwd, p) + "`").join(", ")}.)` : "";
  content.push({ type: "text", text: prompt + note });
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

/** After an early finish, how long the CLI may take to save its session and exit before it is stopped. */
const LINGER_MS = 30_000;

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const { command } = opts;
  if (opts.signal?.aborted) return { status: "cancelled", output: "" };
  const cap = (text: string) => text.slice(0, MAX_OUTPUT).replace(/[\uD800-\uDBFF]$/, "");
  const pending = Promise.resolve(opts.prompt).then((p) => agentInput(opts.cwd, p, command.inlineImages, command.streamInput));
  // A prompt passed as an argument must be known before the CLI starts.
  const early = typeof opts.prompt !== "string" && !command.promptFlag;
  let input = "";
  if (!early) {
    try {
      input = await pending;
    } catch (e) {
      return { status: "error", output: "", error: (e as Error).message };
    }
  }
  if (opts.signal?.aborted) return { status: "cancelled", output: "" };
  return new Promise((resolve) => {
    const args = command.promptFlag ? [...command.args, command.promptFlag, input] : command.args;
    const child = spawn(command.bin, args, { cwd: opts.cwd, env: (opts.env ?? agentEnv()) as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    let sessionId: string | undefined;
    // Finished text blocks, and the deltas of the one being written.
    let streamed = "";
    let partial = "";
    let lastText: string | undefined;
    const join = (a: string, b: string) => (a && b ? `${a}\n\n${b}` : a || b);
    const visible = () => cap(join(streamed, partial));
    // Thinking kept apart from the answer: finished blocks (and preambles), and the one being written.
    let thoughts = "";
    let thinkingPartial = "";
    const thinkingText = () => join(thoughts, thinkingPartial).slice(0, MAX_THINKING).replace(/[\uD800-\uDBFF]$/, "");
    const commitThinking = () => {
      if (!thinkingPartial) return;
      thoughts = join(thoughts, thinkingPartial);
      thinkingPartial = "";
    };
    let final: string | undefined;
    let error: string | undefined;
    let stderr = "";
    let buffer = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let lingerTimer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    const killTree = (signal: NodeJS.Signals) => {
      if (!child.pid || child.pid < 1) return;
      try {
        if (process.platform !== "win32") process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {}
    };
    let stopReason: "cancelled" | "timeout" | null = null;

    const finish = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (stopReason) killTree("SIGKILL");
      opts.signal?.removeEventListener("abort", onAbort);
      const thinking = thinkingText();
      resolve({ ...r, ...(thinking ? { thinking } : {}), ...(sessionId ? { sessionId } : {}) });
    };
    const stop = (reason: "cancelled" | "timeout") => {
      if (stopReason) return;
      stopReason = reason;
      killTree("SIGTERM");
      killTimer = setTimeout(() => killTree("SIGKILL"), 3000);
      killTimer.unref();
    };
    /** A cancelled or timed-out run ends that way, whatever the CLI printed after it was stopped. */
    const finishStopped = () => {
      if (stopReason === "cancelled") finish({ status: "cancelled", output: visible() });
      else if (stopReason === "timeout") finish({ status: "error", output: visible(), error: `timed out after ${Math.round(opts.timeoutMs / 1000)}s` });
      return !!stopReason;
    };
    // The answer is complete: report it now rather than after the CLI has saved its session and
    // exited (0.3-1 s later). The process finishes on its own, and is stopped if it lingers. Not
    // once it was stopped: then it ends cancelled (or timed out) when it exits.
    const complete = () => {
      if (settled || stopReason) return;
      finish({ status: "done", output: final ?? (lastText !== undefined ? cap(lastText) : visible()) });
      if (exited) return;
      lingerTimer = setTimeout(() => killTree("SIGTERM"), LINGER_MS);
      lingerTimer.unref();
    };
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), opts.timeoutMs);
    if (opts.signal?.aborted) stop("cancelled");
    opts.signal?.addEventListener("abort", onAbort);

    let seenLine = false;
    const handle = (line: string) => {
      // Stopped (a callback below can cancel): nothing it prints after that counts.
      if (settled || stopReason) return;
      if (!seenLine) {
        seenLine = true;
        opts.onFirstLine?.();
      }
      if (!sessionId) sessionId = parseSessionId(line);
      opts.onLine?.(line);
      const u = command.parse(line);
      if (!u) return;
      if (u.thinkingDelta) {
        thinkingPartial += u.thinkingDelta;
        opts.onThinking?.(thinkingText());
      }
      if (u.thinking) {
        // The finished block replaces its deltas.
        thinkingPartial = "";
        thoughts = join(thoughts, u.thinking);
        opts.onThinking?.(thinkingText());
      }
      if (!u.thinkingDelta && !u.thinking) commitThinking();
      if (u.delta) {
        partial += u.delta;
        opts.onText(visible());
      }
      if (u.text) {
        streamed = cap(streamed ? `${streamed}\n\n${u.text}` : u.text);
        partial = "";
        lastText = u.text;
        opts.onText(streamed);
      }
      if (u.tool) opts.onTool?.(u.toolName ?? "");
      if (u.tool && visible()) {
        // Text written before using a tool was a preamble ("Let me look at…"), not the answer.
        thoughts = join(thoughts, visible());
        streamed = "";
        partial = "";
        opts.onThinking?.(thinkingText());
        opts.onText("");
      }
      if (u.final !== undefined) final = cap(u.final);
      if (u.error) error = u.error;
      // Codex can send only a usage receipt and put the actual answer in
      // --output-last-message. Wait for the file in that case, otherwise an
      // empty answer would trigger a second paid extraction.
      if (u.complete && !error && !stopReason && (!command.finalFile || final || lastText)) complete();
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let start = 0;
      let nl: number;
      while ((nl = buffer.indexOf("\n", start)) >= 0) {
        handle(buffer.slice(start, nl));
        start = nl + 1;
      }
      if (start > 0) buffer = buffer.slice(start);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      stderr = (stderr + c).slice(-4000);
    });
    child.on("error", (e) => finish({ status: "error", output: visible(), error: `could not start ${command.bin}: ${e.message}` }));
    child.on("close", async (code) => {
      exited = true;
      clearTimeout(lingerTimer);
      if (settled || finishStopped()) return;
      if (buffer) handle(buffer);
      if (settled || finishStopped()) return;
      if (command.finalFile) {
        const path = safeJoin(opts.cwd, command.finalFile);
        const st = await lstat(path).catch(() => null);
        const bytes = st?.isFile() ? await readNoFollow(path, st.ino, st.dev, MAX_OUTPUT * 4) : null;
        const fromFile = bytes?.toString("utf8") ?? "";
        if (fromFile.trim()) final = cap(fromFile.trim());
      }
      const output = final ?? visible();
      if (error || code !== 0) {
        return finish({ status: "error", output, error: error ?? `${command.bin} exited with code ${code}: ${lastLine(stderr)}` });
      }
      finish({ status: "done", output });
    });

    child.stdin.on("error", () => {}); // agent may exit before reading stdin
    if (!early) {
      child.stdin.end(command.promptFlag ? undefined : input);
      opts.onPromptSent?.();
    } else {
      pending.then(
        (text) => {
          if (settled) return;
          child.stdin.end(text);
          opts.onPromptSent?.();
        },
        // No prompt after all (nothing heard): the CLI that was waiting for it goes.
        (e: Error) => {
          killTree("SIGKILL");
          finish({ status: "error", output: "", error: e.message });
        },
      );
    }
  });
}

function lastLine(s: string) {
  return s.trim().split("\n").slice(-3).join(" ").slice(0, 500) || "no output";
}

// ---------------------------------------------------------------------------------------------
// launchd (macOS): keep the bridge running in the background and across logins.

export const LAUNCHD_LABEL = "sg.padsync.bridge";

/** Whether launchd is running the bridge, from `launchctl print gui/<uid>/<label>`: its exit code
 *  (non-zero when the agent isn't loaded) and output. */
export function launchdState(exitCode: number | null, output: string): { loaded: boolean; running: boolean; pid: number | null } {
  if (exitCode !== 0) return { loaded: false, running: false, pid: null };
  const state = /^\s*state = (\S+)/m.exec(output)?.[1];
  const pid = Number(/^\s*pid = (\d+)/m.exec(output)?.[1] ?? NaN);
  return { loaded: true, running: state === "running", pid: Number.isFinite(pid) ? pid : null };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function launchdPlist(opts: { node: string; script: string; path: string; logFile: string }) {
  const args = [opts.node, opts.script, "run"].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(opts.path)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(opts.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(opts.logFile)}</string>
</dict>
</plist>
`;
}

// ---------------------------------------------------------------------------------------------
// Server API

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class BridgeApi {
  server: string;
  private token: string;
  private fetchImpl: typeof fetch;
  /** From the last claim or live renewal: lets renewals skip the token lookup (worker/src/api/bridge.ts). */
  private livePass?: string;
  /** Each claimed job's lease, sent with every later call for it, so a run the Worker has since handed
   *  to another claim (it went stale) can't write over that one. The newest few hundred are kept. */
  private claims = new Map<string, string>();

  constructor(cfg: Pick<BridgeConfig, "server" | "token">, fetchImpl: typeof fetch = fetch) {
    this.server = cfg.server;
    this.token = cfg.token;
    this.fetchImpl = fetchImpl;
  }

  private async call<T>(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<T> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
    const res = await this.fetchImpl(this.server + path, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", ...opts.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      redirect: "error", // never forward the token to another host
    });
    // A disconnect after the headers is still a lost response. In particular,
    // an empty object must never acknowledge a finish or clear a pause.
    const data = await res.json().catch(() => null) as { error?: string } | null;
    if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`);
    if (!data || typeof data !== "object") throw new TypeError("Incomplete bridge response");
    return data as T;
  }

  async courseAccess(signal?: AbortSignal) {
    return (await this.call<{ access: import("./course-tools.ts").CourseAccess }>(
      "GET", "/api/bridge/courses", undefined, { signal, timeoutMs: 8000 })).access;
  }

  courseTool(target: "mac" | "browser", name: string, args: unknown, signal?: AbortSignal) {
    return this.call<{ result: unknown }>("POST", "/api/bridge/courses", { target, name, args }, { signal, timeoutMs: 50000 });
  }

  whoami() {
    return this.call<{ device: { id: string; name: string } }>("GET", "/api/bridge/whoami");
  }

  /** `busy`: the courses (folder ids) with a course job running here, whose other course jobs must wait. */
  async claim(agents: Agent[], info: { hostname?: string; version?: string }, features?: string[], busy: string[] = [], courseOnly = false) {
    // "voice": it transcribes voice messages, so it may claim a turn whose question is still empty.
    const res = await this.call<{ job: ClaimedJob | null; serverTime?: number; livePass?: string; flushMs?: number }>("POST", "/api/bridge/claim", { agents, info, features: features ?? ["chat"], ...(busy.length ? { busy } : {}), ...(courseOnly ? { courseOnly } : {}) });
    if (!("job" in res)) throw new TypeError("Missing claim response");
    if (res.livePass) this.livePass = res.livePass;
    if (res.job?.claimId) {
      this.claims.delete(res.job.id);
      this.claims.set(res.job.id, res.job.claimId);
      if (this.claims.size > 500) this.claims.delete(this.claims.keys().next().value!);
    }
    return res;
  }

  /** A course can outlive the recent-claims cache. Keep its original lease
   * even if another poll evicts the entry or gets a new lease for that id. */
  forClaim(job: ClaimedJob) {
    const run = new BridgeApi({ server: this.server, token: this.token }, this.fetchImpl);
    if (job.claimId) run.claims.set(job.id, job.claimId);
    return run;
  }

  /** How to hear of new jobs at once: a ticket for the sync room's socket (bridge/room.ts). */
  async live(opts?: { signal?: AbortSignal }) {
    const headers = this.livePass ? { "x-padsync-live-pass": this.livePass } : undefined;
    const res = await this.call<{ room?: RoomTicket; livePass?: string }>("POST", "/api/bridge/live", {}, { ...opts, headers });
    if (res.livePass) this.livePass = res.livePass;
    return res;
  }

  library(jobId: string, query: string, fingerprints: string[], signal: AbortSignal) {
    return this.call<{ notebooks: import("./study-citations.ts").NotebookHit[]; sources: { hash: string; name: string }[] }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}/library`, { ...this.lease(jobId), query, fingerprints }, { signal, timeoutMs: 8000 });
  }

  catalog(accounts: CatalogAccount[]) {
    return this.call<{ ok: true }>("POST", "/api/bridge/catalog", { accounts });
  }

  /** A lead's sub-agent cards, as they change (bridge/harness.ts); padSync answers with the ones the student cancelled. */
  subtasks(jobId: string, subtasks: Subtask[]) {
    return this.call<{ ok: true; cancel?: string[] }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}/subtasks`, { ...this.lease(jobId), subtasks });
  }

  /** A course run's AI steps, as they stream (bridge/steps.ts). */
  async workspace(jobId: string, key?: string, data?: string) {
    const response = await this.call<{ rows: {data: string; revision: number}[] }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}/workspace`, { ...this.lease(jobId), key, data }, { timeoutMs: 8000 });
    if (!Array.isArray(response.rows)) throw new TypeError("Missing workspace controls");
    return response;
  }

  /** Pictures of a course run's pages, named by content; the pages carry only their names (bridge/pictures.ts). */
  async pictures(jobId: string, pictures: { id: string; mime: string; data: string }[]) {
    const response = await this.call<{ ok: true }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}/pictures`, { ...this.lease(jobId), pictures });
    if (response.ok !== true) throw new TypeError("Missing picture receipt");
    return response;
  }

  steps(jobId: string, steps: unknown[]) {
    return this.call<{ ok: true }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}/steps`, { ...this.lease(jobId), steps });
  }

  /** Background sub-agents' answers, back to the lead as a new turn of its chat. */
  followUp(jobId: string, results: string, subtasks: Subtask[], studyPack = false) {
    return this.call<{ ok: true; turn?: number }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}/followup`, { ...this.lease(jobId), results, ...(studyPack ? { studyPack } : {}), subtasks: subtasks.map((s) => s.id) });
  }

  /** How much of each Claude and Codex login's plan is used (bridge/usage.ts). */
  usage(accounts: AccountUsage[]) {
    return this.call<{ ok: true }>("POST", "/api/bridge/usage", { accounts });
  }

  /** Where padSync's Lecture tab reaches this Mac's lecture library (bridge/lectern.ts); null: it can't now. */
  lectern(url: string | null) {
    return this.call<{ ok: true }>("POST", "/api/bridge/lectern", { url });
  }

  input(jobId: string, path: string, part: number, opts?: { signal?: AbortSignal }) {
    const claimId = this.claims.get(jobId);
    return this.call<{ data: string }>("GET", `/api/bridge/jobs/${encodeURIComponent(jobId)}/inputs?path=${encodeURIComponent(path)}&part=${part}${claimId ? `&claimId=${encodeURIComponent(claimId)}` : ""}`, undefined, { ...opts, timeoutMs: 120_000 });
  }

  update(jobId: string, u: { trace?: Record<string, number>; question?: string; sessionId?: string; output?: string; append?: string; thinking?: string; thinkingAppend?: string; status?: "done" | "error"; error?: string; files?: JobFile[] }, opts?: { signal?: AbortSignal; timeoutMs?: number }) {
    return this.call<{ status: string; cancelled: boolean }>("POST", `/api/bridge/jobs/${encodeURIComponent(jobId)}`, { ...this.lease(jobId), ...u, ...(u.output === undefined ? {} : { output: u.output.slice(0, MAX_OUTPUT).replace(/[\uD800-\uDBFF]$/, "") }) }, opts);
  }

  private lease(jobId: string) {
    const claimId = this.claims.get(jobId);
    return claimId ? { claimId } : {};
  }
}

export type JobUpdate = Parameters<BridgeApi["update"]>[1];

/** Worth sending again: the request or its answer was lost, or the Worker was briefly unable. */
export function isTransient(e: unknown) {
  if (e instanceof ApiError) return e.status === 408 || e.status === 429 || (e.status >= 500 && e.status < 600);
  // fetch's network failures and our request timeout.
  return e instanceof Error && (e.name === "TypeError" || e.name === "TimeoutError" || e.name === "AbortError");
}

/**
 * A run's last update (done or error), sent until the Worker has it: network failures, timeouts and
 * 408/429/5xx are retried with backoff (1 s, 2 s, 4 s, 8 s), the same payload each time; the Worker
 * treats a repeat of a finish it already saved as done (worker/src/api/jobs.ts update). Anything else,
 * or running out of attempts, throws: the caller must leave the job alone then (it goes stale and is
 * picked up again), never report the finished work as an error. Stops waiting when `signal` aborts.
 */
export async function deliverFinal(api: Pick<BridgeApi, "update">, jobId: string, u: JobUpdate, opts: { signal?: AbortSignal; attempts?: number; delayMs?: number } = {}) {
  const attempts = opts.attempts ?? 5;
  for (let i = 1; ; i++) {
    try {
      const receipt = await api.update(jobId, u);
      if (!(receipt.cancelled === true && receipt.status === "cancelled") &&
          !(receipt.cancelled === false && receipt.status === u.status))
        throw new TypeError("Missing job completion receipt");
      return receipt;
    } catch (e) {
      if (i >= attempts || !isTransient(e) || opts.signal?.aborted) throw e;
      const wait = (opts.delayMs ?? 1000) * 2 ** (i - 1);
      await sleep(wait, undefined, { signal: opts.signal });
    }
  }
}

/**
 * Sends a course run's pictures, again after a dropped connection: their names are their contents, so a
 * repeat changes nothing. An hour's run doesn't end over a few minutes without a network.
 */
export function sendPictures(send: () => Promise<unknown>, signal?: AbortSignal, waits = [1000, 4000, 10_000, 30_000, 60_000, 120_000]) {
  return retryTransfer(send, signal, waits);
}

async function retryTransfer<T>(send: () => Promise<T>, signal: AbortSignal | undefined, waits: number[]) {
  for (let i = 0; ; i++) {
    signal?.throwIfAborted();
    try {
      return await send();
    } catch (e) {
      if (signal?.aborted || i >= waits.length || !isTransient(e)) throw e;
      await sleep(waits[i], undefined, { signal });
    }
  }
}

/**
 * Fetches a job's declared uploads part by part and returns them as ordinary job files, so they go
 * through prepareJobDir like any other input. Each part and file must be exactly its declared size.
 */
export async function fetchUploads(api: Pick<BridgeApi, "input">, job: Pick<ClaimedJob, "id" | "uploads">, signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<JobFile[]> {
  const uploads = job.uploads ?? [];
  const total = uploads.reduce((n, u) => n + u.size, 0);
  let done = 0;
  const out: JobFile[] = [];
  for (const u of uploads) {
    if (!BUNDLE_PATH_RE.test(u.path)) throw new Error(`unsafe file name in job: ${JSON.stringify(u.path.slice(0, 120))}`);
    const parts: string[] = [];
    for (let i = 0; i < u.parts; i++) {
      const { data } = await retryTransfer(() => api.input(job.id, u.path, i, { signal }), signal, [1000, 2000, 4000, 8000]);
      if (typeof data !== "string" || !/^[A-Za-z0-9+/]*=*$/.test(data)) throw new Error(`part ${i} of ${u.path} is not base64`);
      parts.push(data);
      done += data.length;
      onProgress?.(done, total);
    }
    const base64 = parts.join("");
    if (base64.length !== u.size) throw new Error(`${u.path} arrived with ${base64.length} of ${u.size} characters`);
    out.push({ path: u.path, mime: u.mime, base64 });
  }
  return out;
}


/** The JSON event forms emitted by the locally installed agents. */
export function parseSessionId(line: string): string | undefined {
  const e = safeJson(line);
  if (e?.type === 'thread.started' && typeof e.thread_id === 'string') return e.thread_id;
  if ((e?.type === 'system' || e?.type === 'result') && typeof e.session_id === 'string') return e.session_id;
  if (typeof e?.conversation_id === 'string' && e.conversation_id) return e.conversation_id;
  if (typeof e?.result?.conversation_id === 'string' && e.result.conversation_id) return e.result.conversation_id;
  if (typeof e?.step_update?.conversation_id === 'string' && e.step_update.conversation_id) return e.step_update.conversation_id;
}
export function chatHistory(history: {question:string;output:string}[]): string {
  const text = history.map(t => `## User\n${t.question}\n\n## Assistant\n${t.output}`).join('\n\n');
  const note = '[Earlier conversation truncated; newest messages retained.]\n';
  return text.length > 60000 ? note + text.slice(-(60000-note.length)) : text;
}
export function resumeCommand(command: AgentCommand, agent: Agent, sessionId: string): AgentCommand {
  if (agent === 'claude') return {...command,args:[...command.args,'--resume',sessionId]};
  if (agent === 'antigravity') return {...command,args:[...command.args,'--conversation',sessionId]};
  // Keep exec-level flags before the subcommand; resume accepts the session and stdin prompt.
  return {...command,args:[...command.args,'resume',sessionId,'-']};
}
export function expiredSession(error = '') { return /(?:unknown|expired|not found|no .*found|does not exist).*session|session.*(?:unknown|expired|not found|does not exist)|no .*conversation|conversation.*not found/i.test(error); }

/** A missing session gets exactly one fresh attempt with the saved conversation. */
export async function runChatWithFallback(
  resume: boolean,
  run: (resume: boolean, history: boolean) => Promise<RunResult>,
): Promise<RunResult> {
  const result = await run(resume, !resume);
  return resume && result.status === 'error' && expiredSession(result.error)
    ? run(false, true)
    : result;
}

/**
 * Words to expect in a spoken question, for Whisper's prompt: the headings and the distinctive
 * longer words of the page sent with it (notebook.md), most frequent first. Whisper reads about
 * 224 tokens of prompt, so this stays under ~600 characters.
 */
export function vocabularyHint(files: JobFile[], max = 600): string {
  const md = files.find((f) => f.path === "notebook.md")?.text ?? "";
  if (!md) return "";
  const headings = [...md.matchAll(/^#{1,4}\s+(?:\d+\.\s*)?(.+)$/gm)].map((m) => m[1].replace(/\[[^\]]*marks\]/, "").trim());
  const counts = new Map<string, number>();
  const plain = md.replace(/```[\s\S]*?```/g, " ").replace(/\$[^$\n]*\$/g, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  for (const w of plain.match(/[A-Za-z][A-Za-z-]{5,}/g) ?? []) {
    const k = w.toLowerCase();
    if (!COMMON.has(k)) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const words = [...counts].sort((a, b) => b[1] - a[1]).map(([w]) => w);
  let out = "";
  for (const part of [...new Set(headings), ...words]) {
    const next = out ? `${out}, ${part}` : part;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

const COMMON = new Set("because before between called cannot change doesnt either example exported follows following having however itself letter little minutes number number numbers others people please question rather really really reference render renders section sections should something student through without within writing written answer always another another around became become below better changed choose chosen course create during enough every exactly expect figure figures having important instead little making matter number output points pretty remember result return returns screen second seems simple solution source sources special statement student studying support taking things though thought together toward typed unless useful usually various whether while within would yourself notebook handwriting padsync".split(" "));
