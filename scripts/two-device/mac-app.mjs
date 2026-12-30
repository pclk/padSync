// The Mac app (mac/, docs/developer/06-mac-app.md) against a local Worker: the real app, a Debug build,
// signed in through PADSYNC_TEST_*, beside a touch "iPad" browser. The app is driven through its
// debug control server (mac/PadSyncMac/Debug/TestControlServer.swift); the bridge is played with a
// device token, as in subagents.mjs.
//
//   npm run build && npm run serve:devices        (README.md)
//   node scripts/two-device/mac-app.mjs
//
// PARK_MS (default 0, --soak for 10 minutes) is how long the window stays parked before the iPad draws. The soak is longer
// than the ~4 minutes after which WebKit throttles a hidden page hard (docs/developer/06-mac-app.md).
// MAC_APP points at a built padSync.app; without it the Debug build in mac/build is updated incrementally
// (xcodegen and Xcode). The app's window appears on this Mac while the check runs.
import { BridgeApi } from "../../bridge/lib.ts";
import { runCourseTool } from "../../bridge/course-client.ts";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { rmSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { macCheckOptions } from "./lib.mjs";
import { pdf } from "./pdf-fixture.mjs";
import { BASE, ipad as openIpad, importFile, rows, sessionToken, until, wait } from "./devices.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const { audio, parkMs: PARK_MS } = macCheckOptions(process.argv.slice(2), process.env.PARK_MS);
let PORT;
const exited = new AbortController();
const binary = path.join(appPath(), "Contents/MacOS/padSync");
const work = mkdtempSync(path.join(os.tmpdir(), "padsync-mac-app-"));
const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
};

/** The API as the signed-in student, or as the Mac's bridge with `bearer`. */
async function api(method, url, body, bearer) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie: `padsync_session=${sessionToken()}` }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** The app's control server. */
async function ctl(method, route, body) {
  exited.signal.throwIfAborted();
  const res = await fetch(`http://127.0.0.1:${PORT}${route}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.any([exited.signal, AbortSignal.timeout(route === "/health" ? 1000 : 30_000)]),
  }).catch((error) => {
    exited.signal.throwIfAborted();
    throw new Error(`Debug app pid ${app.pid} control :${PORT}${route}: ${error.cause?.code ?? error.message}`, { cause: error });
  });
  const data = await res.json();
  if (res.status === 500 && body?.type === "eval") throw new PageError(data.error);
  if (!res.ok) throw new Error(`${route}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}
// Navigation can invalidate a page evaluation. Never hide a lost control connection.
class PageError extends Error {}
const duringNavigation = (error) => {
  if (error instanceof PageError) return false;
  throw error;
};
const state = () => ctl("GET", "/state");
const act = (type, extra = {}) => ctl("POST", "/action", { type, ...extra });
/** Runs `js` (an async function's body) in the app's page and returns its value. */
const inApp = async (js) => (await act("eval", { js })).value;

/** The app's rows of one kind for a notebook, read from its IndexedDB. */
const appRows = (notebookId, kind) => inApp(`
  return await new Promise((ok, fail) => {
    const r = indexedDB.open("padsync");
    r.onerror = () => fail(r.error);
    r.onsuccess = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("entities")) { db.close(); return ok([]); }
      const q = db.transaction("entities", "readonly").objectStore("entities").index("[notebookId+kind]").getAll([${JSON.stringify(notebookId)}, ${JSON.stringify(kind)}]);
      q.onsuccess = () => { db.close(); ok(q.result.map((e) => ({ id: e.id, deleted: !!e.deleted }))); };
      q.onerror = () => { db.close(); fail(q.error); };
    };
  });`);

function appPath() {
  if (process.env.MAC_APP) return process.env.MAC_APP;
  const app = path.join(root, "mac/build/Build/Products/Debug/padSync.app");

  console.log("Building the Mac app (Debug)…");
  execFileSync(process.execPath, [path.join(root, "scripts/xcodegen-if-stale.mjs"), "mac"], { cwd: root, stdio: "inherit" });
  execFileSync(path.join(root, "scripts/apple-build.sh"), ["-project", "PadSyncMac.xcodeproj", "-scheme", "PadSyncMac", "-quiet", "-configuration", "Debug", "-derivedDataPath", "build", "-destination", "platform=macOS", "ONLY_ACTIVE_ARCH=YES", "ARCHS=arm64", "COMPILER_INDEX_STORE_ENABLE=NO", "DEBUG_INFORMATION_FORMAT=dwarf", "build"], { cwd: path.join(root, "mac"), stdio: "inherit" });
  return app;
}

// A pen drag on the iPad page's pad, as the Pencil would (ink.mjs).
async function drag(page, y, steps = 12) {
  const box = await page.locator("[data-section-id]").first().boundingBox();
  const x0 = box.x + box.width * 0.55, x1 = box.x + box.width * 0.85;
  await page.mouse.move(x0, box.y + y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x0 + ((x1 - x0) * i) / steps, box.y + y + Math.sin(i / 3) * 20);
    await wait(5);
  }
  await page.mouse.up();
}

/**
 * Plays half a second of tone, as dialogue mode plays the AI's voice, and reports whether it played
 * without a click, how long from play() to sound, and whether playback moved on. An async function's
 * body, for the app (inApp) or a browser page (evaluate).
 */
const AUDIO_PROBE = `
  const rate = 24000, n = rate / 2, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i / rate * 2 * Math.PI * 440) * 8000, true);
  const audio = new Audio(URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
  const t0 = performance.now();
  const playing = new Promise((ok) => audio.addEventListener("playing", () => ok(performance.now() - t0), { once: true }));
  try { await audio.play(); } catch (e) { return { played: false, error: e.name }; }
  const startMs = await Promise.race([playing, new Promise((ok) => setTimeout(() => ok(null), 3000))]);
  await new Promise((ok) => setTimeout(ok, 300));
  return { played: true, startMs: startMs === null ? null : Math.round(startMs * 10) / 10, advanced: audio.currentTime > 0.1 };`;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const macPdfs = [];
/** PDFs imported on the Mac are on the server by default, so another device opens them without it. */
async function importedPdfs() {
  const importPdf = async (name, extra) => {
    const file = path.join(work, `${name}.pdf`);
    writeFileSync(file, pdf(name));
    const made = await act("importPDF", { path: file, ...extra });
    macPdfs.push(made.document);
    return made;
  };
  const onServer = async (id) => (await fetch(`${BASE}/api/pdfs?id=${id}`, { headers: { cookie: `padsync_session=${sessionToken()}` } })).status;
  const fresh = await importPdf("Imported today");
  check(!fresh.document.startsWith("local-") && (await onServer(fresh.document)) === 200, "a PDF imported on the Mac is on the server", fresh.document);
  const kept = await importPdf("Imported before", { upload: false });
  await act("sendKeptPDFs");
  check(kept.document.startsWith("local-") && (await onServer(kept.document)) === 404, "one kept on the Mac by choice isn't sent");
  // The same PDF as an import from before uploads were the default: nothing was chosen for it.
  const sent = await act("sendKeptPDFs", { undecided: true });
  check(sent.done && !sent.waiting.length && (await onServer(kept.document)) === 200, "an older Mac-only PDF is sent under the id its pages use", JSON.stringify(sent));
  return [fresh, kept];
}

/** Opens each notebook on the iPad and waits for its PDF page to draw. */
async function opensOnIpad(notebooks) {
  for (const { notebook, document: id } of notebooks) {
    await ipad.page.goto(`${BASE}/notebook?id=${notebook}`);
    const drawn = await ipad.page.waitForFunction(() => {
      // Drawn on a canvas or as an <img> (PdfBackground.tsx, course-offline.mjs).
      const bg = document.querySelector("[data-pdf-background]"), img = bg?.querySelector("img"), canvas = bg?.querySelector("canvas");
      return (!!img && img.complete && img.naturalWidth > 0) || (!!canvas && canvas.width > 0 && canvas.style.display !== "none");
    }, null, { timeout: 30_000 }).then(() => true, () => false);
    check(drawn, "the iPad draws a PDF imported on the Mac with the Mac app closed", id);
  }
}

async function closeApp() {
  if (!app?.pid || app.exitCode !== null || app.signalCode) return;
  const closed = once(app, "exit");
  app.kill("SIGTERM");
  const timer = setTimeout(() => app.kill("SIGKILL"), 3000);
  await closed;
  clearTimeout(timer);
}

// Exercise the iPhone wire contract from the other signed-in device. Start
// while WebKit is cold and no course panel has ever been opened on the Mac.
async function phoneCourseJobs(notebook, bridge) {
  const courseId = "remote-" + notebook, now = Date.now();
  const phone = async (path, data) => {
    const response = await ipad.page.request.fetch(BASE + path, {
      method: data ? "POST" : "GET", ...(data && { data, headers: { origin: BASE } }),
    });
    if (!response.ok()) throw new Error(path + " " + await response.text());
    return response.json();
  };
  const start = async (action, files) => {
    const { id } = await phone("/api/jobs/course-requests", { requestId: crypto.randomUUID(), courseId, action, files, target: "mac" });
    const ready = await until(async () => {
      const job = (await phone("/api/jobs/overview")).jobs.find(j => j.id === id);
      if (job?.error) throw new Error(job.error);
      return job?.status === "queued";
    }, 30000, 250);
    if (!ready) {
      const { webStarted, url, nativeSyncStatus } = await state();
      const web = webStarted && await inApp('return { service: !!window.padsyncMaterials?.courseRequests, ready: document.readyState }').catch(e => e.message);
      throw new Error("Mac did not prepare " + action + " " + JSON.stringify({ webStarted, url, nativeSyncStatus, web }));
    }
    const { job } = await api("POST", "/api/bridge/claim", {
      agents: ["claude", "codex", "antigravity"], features: ["pipeline", "sources"], notebookId: courseId,
    }, bridge);
    check(job?.id === id && (await state()).nativePath === "/", "Remote " + action + " keeps its job id and leaves the Mac on Library");
    return job;
  };
  await api("POST", "/api/sync", { since: 0, events: [], changes: [{
    id: courseId, notebookId: courseId, parentId: "", kind: "folder", deleted: 0, hlc: now + "-0001-remote",
    data: { name: "Remote", createdAt: now, course: { code: "REMOTE", concepts: [{ id: "C1", label: "Logic", week: 1 }] } },
  }] });
  const scan = await start("scan");
  check(scan.kind === "sources" && JSON.parse(scan.question).course === "REMOTE", "Scan uses the synced course code");
  await api("POST", "/api/bridge/jobs/" + scan.id, {
    claimId: scan.claimId, status: "done", files: [{ path: "scan.json", mime: "application/json", text: JSON.stringify({
      version: 1, course: "REMOTE", folder: "REMOTE", found: true, scannedAt: now, skipped: [],
      files: [{ path: "Week 1 Notes.md", class: "readable", size: 600, mtime: now, sha256: "notes" },
        { path: "Week 1 Extra.md", class: "readable", size: 500, mtime: now, sha256: "extra" }],
    }) }],
  }, bridge);
  const syncedFile = async () => {
    const { changes } = await phone("/api/sync", { since: 0, events: [], changes: [] });
    return changes.find(s => s.notebookId === courseId && s.kind === "source" && s.data.fingerprint === "notes");
  };
  const file = await until(syncedFile, 20000, 250);
  if (!file) {
    const mac = await inApp(`
      const db = await new Promise(ok => { const q = indexedDB.open("padsync"); q.onsuccess = () => ok(q.result); });
      const q = db.transaction("entities").objectStore("entities").index("kind").getAll("source");
      return await new Promise(ok => { q.onsuccess = () => ok(q.result); });
    `);
    throw new Error("Scanned source missing from sync. Mac rows " + JSON.stringify(mac));
  }
  check(file.value.data.state === "new", "The Mac reconciles a phone scan and syncs its new source back");
  const run = await start("process", [{ id: file.value.id, fingerprint: "notes" }]);
  const plan = JSON.parse(run.files.find(f => f.path === "pipeline.json").text);
  check(plan.step === "process" && plan.sources.length === 2 && plan.only?.length === 1 && plan.only[0] === file.value.id,
    "The Mac processes only the file picked on the phone");
  await api("POST", "/api/bridge/jobs/" + run.id, { claimId: run.claimId, output: "(1/1) Week 1 Notes.md" }, bridge);
  const name = "Week 1 Slides.pdf", bytes = pdf("Import during processing " + notebook);
  const hash = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path.join(work, name), bytes);
  const imported = await act("importCourseFile", { courseId, name });
  const uploaded = await until(async () => {
    const response = await ipad.page.request.get(BASE + "/api/pdfs?id=source-" + hash);
    return response.ok() && (await response.json()).sha256 === hash;
  }, 20000, 250);
  check(imported.added === 1 && uploaded && (await phone("/api/jobs/" + run.id)).job.status === "running",
    "The Mac imports and uploads a new course PDF while the same pipeline keeps running");
  const activity = await phone("/api/jobs/" + run.id + "/activity?files=1");
  check(activity.files.length === 1 && activity.files[0].path === "Week 1 Notes.md" && activity.lines[0].includes("Notes.md"),
    "The phone sees the exact file list and live Mac activity");
  await phone("/api/jobs/" + run.id + "/workspace", { paused: true, instructions: "Add examples" });
  const paused = (await phone("/api/jobs/overview")).jobs.find(j => j.id === run.id);
  check(paused.progress.status === "Paused" && paused.instructions === "Add examples", "The queue reflects remote controls");
  await phone("/api/jobs/" + run.id + "/workspace", { paused: false });
  await api("POST", "/api/bridge/jobs/" + run.id, {
    claimId: run.claimId, status: "done", files: [{ path: "result.json", mime: "application/json", text: JSON.stringify({
      version: 1, course: "REMOTE", step: "process", processed: [{ id: file.value.id, fingerprint: "notes", units: 1, dropped: 0, events: 0 }],
      failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [],
    }) }],
  }, bridge);
  const published = await until(async () => (await syncedFile())?.data.processed?.fingerprint === "notes", 20000, 200);
  check(!!published, "The submitting desktop publishes the phone-started processing result");
  const report = await phone("/api/jobs/" + run.id + "/activity?files=1");
  check(report.files[0].result === "Processed", "The phone sees the processed file after publication");
  const rest = await start("process");
  const remaining = JSON.parse(rest.files.find(f => f.path === "pipeline.json").text);
  const pending = remaining.sources.filter(s => remaining.only?.includes(s.id)).map(s => s.path).sort();
  check(pending.join() === ["Week 1 Extra.md", name].join(), "The next run picks up the untouched file and the new import");
  await phone("/api/jobs/" + rest.id + "/cancel", {});
}

// Use the real external agent transport with a private token. Only the scanner
// and writer are fixtures. The Mac must collect, publish and sync each result.
async function courseAgentCheck(token) {
  const cfg = { server: BASE, token };
  const client = new BridgeApi(cfg);
  const { device } = await client.whoami();
  await api("PUT", "/api/tokens/" + device.id + "/courses", { access: "full" });
  const access = await client.courseAccess();
  const call = async (name, args) => {
    const result = await runCourseTool(client, cfg, "mac", access, name, args);
    if (result.isError) throw new Error(name + ": " + result.text);
    return JSON.parse(result.text);
  };
  const code = "AUTO101";
  const { courseId } = await call("create_course", { code });
  check((await call("list_courses", {})).some(c => c.courseId === courseId), "A course created by an agent is visible to the Mac");
  const tool = (name, extra = {}) => call(name, { courseId, ...extra });
  const run = async (name, args, path, result) => {
    const { jobId } = await tool(name, args);
    const { job } = await api("POST", "/api/bridge/claim", {
      agents: ["claude", "codex", "antigravity"], features: ["pipeline", "sources"], notebookId: courseId, courseOnly: true,
    }, token);
    if (job?.id !== jobId) throw new Error("Missing course job " + jobId);
    await api("POST", "/api/bridge/jobs/" + jobId, {
      claimId: job.claimId, status: "done", files: [{ path, mime: "application/json", text: JSON.stringify({ version: 1, course: code, ...result }) }],
    }, token);
    const done = await tool("get_job_status", { jobId, waitSeconds: 15 });
    if (done.collecting || done.status !== "done") throw new Error("Collection failed " + JSON.stringify(done));
    return jobId;
  };
  await tool("configure_processing", { workflow: { mode: "manual" }, scope: { autoAssign: false } });
  await run("scan_sources", {}, "scan.json", { folder: code, found: true, scannedAt: Date.now(), skipped: [],
    files: [{ path: "Week 1 Logic.md", class: "readable", size: 600, mtime: 1, sha256: "1".repeat(64) }] });
  const [{ id, fingerprint }] = await tool("list_sources");
  const result = { processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [] };
  const jobId = await run("propose_topics", {}, "result.json", { ...result, step: "concepts",
    proposal: { concepts: [{ id: "C1", week: 1, label: "Logic" }], weeks: [], added: ["C1"] } });
  await tool("approve_topics", { jobId, decision: "approve" });
  await run("process_files", { files: [{ id, fingerprint }] }, "result.json", { ...result, step: "process",
    processed: [{ id, fingerprint, units: 1, dropped: 0, events: 0 }],
    pages: [{ doc: "auto101/w01/reference", week: 1, kind: "reference", title: "Logic", solutions: {},
      html: '<section data-concept="C1"><p>Logical statements.</p></section>' }] });
  const report = await tool("verify_results");
  const book = report.weeks[0]?.lesson;
  check(book && !report.pending.count && !report.weeks[0].missingLessonSections.length &&
    (await tool("read_course_page", { book })).sections.some(s => s.text.includes("Logical statements")),
    "The agent can verify the exact published lesson", JSON.stringify(report));
  const synced = book && await until(async () => {
    const res = await ipad.page.request.post(BASE + "/api/sync", { data: { since: 0, events: [], changes: [] }, headers: { origin: BASE } });
    return (await res.json()).changes.some(r => r.id === book);
  }, 15000, 250);
  check(!!synced, "The second device sees the agent's published notebook");
  await api("PUT", "/api/tokens/" + device.id + "/courses", { access: "off" });
}

/** The saved window the app is started with. */
const OPENS = { width: 1400, height: 900 };

async function nativeShell(notebook, bridge) {
  async function snapshot(name, size) {
    if (!process.env.SHOTS) return;
    mkdirSync(process.env.SHOTS, { recursive: true });
    const before = size && await act("notebookLayout");
    try {
      if (size) await act("notebookLayout", size);
      await wait(350); // Let the native view update and finish its transition.
      await act("snapshot", { path: path.resolve(process.env.SHOTS, `native-${name}.png`) });
    } finally {
      if (before) await act("notebookLayout", { width: before.width, height: before.height });
    }
  }
  const initial = await state();
  check(initial.shellMode === "native" && initial.webStarted === false, "starts in Native Shell with WebKit lazy/unloaded", JSON.stringify({ shellMode: initial.shellMode, webStarted: initial.webStarted }));

  // Native GRDB PadData sync pulls notebook & pending card and drives Dock badge without WebKit.
  const synced = await until(async () => {
    const s = await state();
    return s.nativeNotebooks >= 1 && s.nativePendingCards >= 1 && s.dockBadge === String(s.nativePendingCards) ? s : false;
  }, 20_000, 25);
  check(!!synced, "native GRDB MacStore syncs notebook, pending card and sets Dock badge without WebKit", synced ? `${synced.ms} ms, webStarted=${synced.value.webStarted}` : "timed out");
  check(synced && synced.value.webStarted === false, "WebKit remained unloaded throughout native sync & badge update");

  // Open Notebook (with native Chat panel), Settings, and Course Sources — WebKit must remain unloaded!
  await act("open", { path: `/notebook?id=${notebook}` });
  // A sidebar once pinned a 1,052 pt minimum across every later screen. The page and the chat are the only panes, under the 56 pt bar.
  const initialLayout = await act("notebookLayout");
  check(initialLayout.width === OPENS.width && initialLayout.height === OPENS.height, "The window opens at the size it was left",
    `${initialLayout.width} × ${initialLayout.height}`);
  try {
    for (const [width, panes, chat] of [[1280, 2, true], [940, 2, true], [760, 2, true], [940, 1, false], [1280, 2, true]]) {
      let layout = await act("notebookLayout", { width, chat });
      const fits = await until(async () => {
        layout = await act("notebookLayout");
        return layout.width === width && layout.panes === panes && layout.left === 0 && layout.right === width && layout.documentFits && layout.canvasWidth >= 320 && layout.canvasTop === 56;
      }, 5000, 25);
      await snapshot(`notebook-${width}${chat ? "" : "-without-chat"}`);
      check(!!fits, `Native notebook fits ${panes} panes at ${width} pt, under the bar`, JSON.stringify(layout));
    }
  } finally {
    await act("notebookLayout", { width: initialLayout.width, chat: true });
  }
  // Start from the page with chat closed. Only the Work Sonnet has 70% left.
  const logins = ["claude", "claude_work"];
  const models = [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }];
  await api("POST", "/api/bridge/catalog", { accounts: logins.map(id => ({ id, label: id, agent: "claude", models })) }, bridge);
  await api("POST", "/api/bridge/usage", { accounts: logins.map((account, i) => ({
    agent: "claude", account, at: Date.now(), windows: [
      { id: "five_hour", label: "5h", usedPercent: i ? 30 : 5 },
      { id: "seven_day", label: "Week", usedPercent: i ? 20 : 75 },
      { id: "seven_day_opus", label: "Opus", usedPercent: 95 },
    ],
  })) }, bridge);
  await act("notebookLayout", { chat: false, pauseFollow: true });
  await ipad.page.evaluate(() => window.scrollBy(0, 150));
  const followPaused = await until(async () => {
    const s = await act("notebookLayout");
    return s.ipadHere && !s.following && s.panes === 1;
  }, 5000);
  const typedChat = await act("palette", { keys: ["shift+a", "7", "space"] });
  let writing;
  const picked = await until(async () => {
    writing = await act("notebookLayout");
    return writing.account === "claude_work" && writing.model === "sonnet";
  }, 3000);
  check(followPaused && writing.following && writing.panes === 2 && writing.draft === "A7 " && picked,
    "Typing opens chat, follows the iPad and selects Claude by the tightest applicable limit", JSON.stringify({ ...writing, focus: typedChat.focus }));
  await act("notebookLayout", { pauseFollow: true });
  const continued = await act("palette", { keys: ["7", "a"] });
  const resumed = await act("notebookLayout");
  check(resumed.following && resumed.draft === "A7 7a", "A digit resumes an existing draft at the end", continued.focus);
  // A prompt sent from the iPad, with this Mac on another chat and its panel hidden. The iPad shows
  // nothing about it, so the Mac has to open the chat the reply comes in.
  const asked = (await api("POST", "/api/chat/threads", { notebookId: notebook, agent: "claude", title: `Asked on the iPad ${Date.now()}` })).thread;
  const ping = (deleted) => api("POST", "/api/sync", { since: 0, events: [], changes: [{
    id: "chatping-maccheck", kind: "presence", notebookId: notebook, parentId: "", deleted,
    hlc: `${String(Date.now()).padStart(13, "0")}-0000-maccheck`,
    data: { device: "maccheck", deviceKind: "chat", chatThreadId: asked.id, at: Date.now() },
  }] });
  // Sent with a long lesson's page as the iPad draws it: 1,376 × 5,693.
  const page = "renders/01-long-lesson.png";
  const picture = await ipad.page.evaluate(() => {
    const c = Object.assign(document.createElement("canvas"), { width: 1376, height: 5693 });
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#1e293b"; g.font = "28px sans-serif";
    for (let i = 0; i < 90; i++) g.fillText(`${i + 1}. True or false: if x + y = 0, then ax + by = 0 for all a and b.`, 60, 70 + i * 62);
    return c.toDataURL("image/png").split(",")[1];
  });
  await api("POST", `/api/chat/threads/${asked.id}/turns`, { question: "Check my working on this page", uploads: [],
    files: [{ path: "notebook.md", mime: "text/markdown", text: "# Notebook" }, { path: page, mime: "image/png", base64: picture }] });
  const elsewhere = await act("notebookLayout", { chat: false });
  await ping(0);
  let handed;
  const shown = await until(async () => {
    handed = await act("notebookLayout");
    return handed.thread === asked.id && handed.chatTitle === asked.title && handed.panes === 2;
  }, 10_000, 50);
  check(elsewhere.thread !== asked.id && !!shown && handed.draft === "A7 7a", "A prompt from the iPad opens its chat here and keeps the draft",
    JSON.stringify({ from: elsewhere.thread, to: handed.thread, title: handed.chatTitle, panes: handed.panes, draft: handed.draft, ms: shown?.ms }));
  // Under the question, what the AI got: a click shows it at the width of the sheet.
  let missed = "";
  const opened = await until(async () => {
    await act("click", { label: `Open the picture sent: ${page}` }).then(() => { missed = "clicked, no sheet"; }, (e) => { missed = e.message; });
    return (await act("notebookLayout")).sheet;
  }, 10_000, 500);
  check(!!opened, "The page picture sent with a question opens from the notebook's chat", opened ? "" : missed);
  if (process.env.SHOTS && opened) {
    await wait(800);
    await act("snapshot", { path: path.resolve(process.env.SHOTS, "native-sent-picture.png"), menu: true });
  }
  if (opened) {
    await act("click", { label: "Done", menu: true });
    check(!!(await until(async () => !(await act("notebookLayout")).sheet, 5000, 100)), "Done closes the picture");
  }
  await snapshot("prompt-from-ipad");
  await ping(1); // The web editor opened later takes a ping under a minute old too.

  // Leave the pasted image selected. The next iPad scroll should dismiss its controls and move the Mac.
  await act("notebookLayout", { pasteImage: true });
  const pictureSelected = await until(async () => (await act("notebookLayout")).selectedImage, 5000);
  const received = await until(async () => (await rows(ipad.page, notebook, "image")).some((r) => !r.deleted), 10_000, 100);
  const beforeScroll = await act("notebookLayout");
  check(pictureSelected && received && beforeScroll.following, "Pasting a picture syncs it to the iPad and keeps Follow on", JSON.stringify(beforeScroll));
  const originalY = await ipad.page.evaluate(() => {
    const y = window.scrollY;
    document.querySelectorAll("[data-section-slot]")[1].scrollIntoView();
    return y;
  });
  const followed = await until(async () => {
    const s = await act("notebookLayout");
    return s.following && !s.selectedImage && s.top > beforeScroll.top + 64;
  }, 5000);
  check(!!followed, "The Mac follows the next iPad scroll and clears the picture selection without Done");
  await ipad.page.evaluate((y) => window.scrollTo(0, y), originalY);

  await api("POST", "/api/bridge/catalog", { accounts: [] }, bridge);
  await act("open", { path: "/settings" });
  await snapshot("settings");
  if (process.env.SHOTS) {
    await act("settingsSection", { section: "notebook" });
    await snapshot("settings-notebook");
    await act("open", { path: "/cards?tab=approve" });
    await snapshot("approve");
  }
  const afterNativeNav = await act("open", { path: "/sources?course=gone" });
  await snapshot("library");
  await snapshot("library-short", { width: 960, height: 480 });
  check(afterNativeNav.nativePath === "/", "A course page without its course opens the Library", afterNativeNav.nativePath);
  check(afterNativeNav.shellMode === "native" && afterNativeNav.webStarted === false, "Notebook + Native Chat, Settings, and Library open with zero WebKit boot", JSON.stringify({ shellMode: afterNativeNav.shellMode, webStarted: afterNativeNav.webStarted }));

  // ⌘K with real key events: find the notebook, rename it from its actions, take that back, open it.
  const first = await act("palette", { open: true });
  const named = first.groups.flatMap((g) => g.rows).find((r) => r.id.endsWith(notebook))?.title ?? "";
  const typed = await act("palette", { query: named.toLowerCase().slice(0, -1) });
  check(!!named && typed.selected === named, "⌘K finds the notebook before its name is finished", JSON.stringify({ named, selected: typed.selected }));
  const actions = await act("palette", { keys: ["right"] });
  const asking = await act("palette", { query: "rename", keys: ["return"] });
  const renamed = await act("palette", { query: "Renamed in ⌘K", keys: ["return"] });
  check(!renamed.open && renamed.receipt.includes("Renamed in ⌘K"), "→ lists what else to do, and Rename says what it did", JSON.stringify([typed, actions, asking, renamed].map((s) => [s.steps, s.selected, s.receipt, s.focus])));
  await act("palette", { open: true, query: "undo", keys: ["return"] });
  await until(async () => (await act("palette", { open: true, query: named })).selected === named, 5000, 100);
  await act("palette", { keys: ["return"] });
  check((await state()).nativePath.includes(notebook), "Undo brings the name back, and Return opens it");
  await act("open", { path: "/" });

  await phoneCourseJobs(notebook, bridge);
  await courseAgentCheck(bridge);
  const courseId = "course-" + notebook;
  const now = Date.now();
  const row = (id, kind, data, n) => ({ id, kind, notebookId: courseId, parentId: "", deleted: 0, data, hlc: `${now}-000${n}-maccheck` });
  await api("POST", "/api/sync", { since: 0, events: [], changes: [
    row(courseId, "folder", { name: "CS1231", createdAt: now, course: { code: "CS1231", concepts: [{ id: "C1", label: "Logic", week: 1 }] } }, 1),
    row("admin-" + notebook, "source", { name: "Deadlines.md", path: "Admin/Deadlines.md", size: 10, state: "processed", class: "readable", origin: "folder", fingerprint: "b", modifiedAt: now, addedAt: now, seenAt: now }, 3),
    row("lecture-" + notebook, "source", { name: "Logic.pdf", path: "Logic.pdf", size: 100000, state: "new", class: "readable", origin: "folder", fingerprint: "a", modifiedAt: now, addedAt: now, seenAt: now }, 2),
    row("lab-" + notebook, "source", { name: "MATLAB Week 1.pdf", path: "MATLAB Week 1.pdf", size: 5000, state: "processed", class: "readable", origin: "folder", fingerprint: "lab", processed: { at: now, fingerprint: "lab", units: 0 }, modifiedAt: now, addedAt: now, seenAt: now }, 4),
  ] });
  const inline = await until(async () => {
    let s = await state();
    // Until the course syncs, its page is the Library.
    if (!s.nativePath.startsWith("/sources")) s = await act("open", { path: "/sources?course=" + courseId });
    return s.updatePagesCourse === courseId && s.sourcesWorkspace === "Pipeline" && s.workspaceReady && s.webStarted && s.shellMode === "native" && !s.hasSheet;
  }, 20000);
  check(!!inline, "Sources displays course processing and the live pipeline together without opening a sheet");
  let review;
  const ready = await until(async () => {
    review = await act("materialsReview", { courseId });
    return review.topics === 1 && review.presets === 3 && review.pending?.[0] === "lecture-" + notebook;
  }, 20000, 25);
  check(ready && (await state()).shellMode === "native", "Update pages reads pending files and estimates without switching screens", JSON.stringify(review));

  // An installed Mac can start the old offline page while a new worker waits.
  // Recreate the old pending-only check and queue a real update in this test profile.
  const reread = { courseId, reprocess: "lab-" + notebook };
  const selected = await act("materialsReview", reread);
  check(selected.includedIds?.join() === reread.reprocess, "Mac reviews just the processed file, excluding the new PDF", JSON.stringify(selected));
  await inApp(`
    const sw = navigator.serviceWorker;
    await sw.ready;
    const reg = await sw.register("/sw.js?mac-update", { updateViaCache: "none" });
    const worker = reg.installing;
    if (worker) await new Promise(resolve => worker.addEventListener("statechange", () => {
      if (["installed", "redundant"].includes(worker.state)) resolve();
    }));
    if (!reg.waiting) throw Error("Expected an update waiting behind the open page");
    const current = window.padsyncMaterials;
    window.padsyncMaterials = async request => {
      if (request.action === "review" && request.picked?.includes(${JSON.stringify(reread.reprocess)}))
        throw Error("The file list changed. Reload to review it.");
      return current(request);
    };
    return true;`);
  const recovered = await act("materialsReview", reread);
  check(recovered.includedIds?.join() === reread.reprocess && recovered.pending?.join() === "lecture-" + notebook &&
    await inApp('return navigator.serviceWorker.controller?.scriptURL.endsWith("?mac-update")'),
    "A stale Mac course page activates the waiting update and retries the same selection", JSON.stringify(recovered));

  await act("materialsReview", { courseId, change: { account: "codex", model: "gpt-6.3-astra", customId: true } });
  await act("materialsReview", { courseId, change: { effort: "high" } });
  const saved = await act("materialsReview", { courseId });
  check(saved.account === "codex" && saved.model === "gpt-6.3-astra" && saved.effort === "high" && saved.tokens > 0,
    "native course controls retain the chosen login, model, effort and source estimate", JSON.stringify(saved));

  const setPlan = sourcePlan => act("materialsReview", {courseId, sourcePlan});
  const limited = await setPlan({mode:"only",week:1});
  check(limited.scope === "Only Week 1" && limited.included === 0 && limited.tokens === 0, "Week 1 waits for an unassigned PDF");
  const assigned = await setPlan({id:"lecture-"+notebook,fingerprint:"a",choice:{week:1,pages:"2"}});
  check(assigned.included === 1 && assigned.tokens === 500, "Assigning a PDF page updates the Mac estimate");
  await setPlan({id:"lecture-"+notebook,fingerprint:"a",choice:{}});
  await setPlan({mode:"all"});

  const fallback = change => act("materialsReview", { courseId, change: { fallback: change } });
  await fallback({ action: "add", account: "claude", model: "opus" });
  await fallback({ action: "add", account: "claude", model: "sonnet" });
  await fallback({ action: "up", index: 1 });
  const ordered = await act("materialsReview", { courseId });
  check(ordered.fallbacks?.join(",") === "sonnet,opus", "native course controls retain fallback order", JSON.stringify(ordered));
  const removed = await fallback({ action: "remove", index: 0 });
  check(removed.fallbacks?.join(",") === "opus", "native course controls remove a fallback", JSON.stringify(removed));

  await act("materialsReview", { courseId, saveDefault: true, courseModels: {
    base: { model: "claude:claude:opus" }, roles: { writer: { model: "claude:claude:sonnet" } }, fallbacks: [], escalate: true,
  } });
  const defaults = await act("materialsReview", { courseId });
  check(defaults.inherited && defaults.modelSummary === "Opus + 1",
    "The native model editor saves the pipeline default and its writing exception", JSON.stringify(defaults));

  for (const [panel, tab] of [["workspace", "Pipeline"], ["materials", "Review"], ["orphans", "Topics"], ["study", "Study"]]) {
    await act("open", { path: "/sources?course=" + courseId + "&panel=" + panel });
    const ready = await until(async () => {
      const s = await state();
      return s.shellMode === "native" && s.sourcesWorkspace === tab && s.workspaceReady && !s.hasSheet && !s.url?.includes("/sources");
    }, 15000);
    check(!!ready, "Native Sources opens " + tab + " without the web shell");
    await snapshot("sources-" + tab.toLowerCase(), { width: 1280, height: 850 });
    if (tab === "Pipeline") await snapshot("sources-compact", { width: 760, height: 680 });
  }
  await act("open", { path: "/sources?course=" + courseId + "&panel=workspace" });
  // A deploy while the app was open leaves the hidden page on the previous build. A run it started would
  // come out as that build knew how to show it, so the page moves to the waiting build first.
  await inApp(`
    const reg = await navigator.serviceWorker.register("/sw.js?mac-run", { updateViaCache: "none" });
    const worker = reg.installing;
    if (worker) await new Promise(resolve => worker.addEventListener("statechange", () => {
      if (["installed", "redundant"].includes(worker.state)) resolve();
    }));
    if (!reg.waiting) throw Error("Expected an update waiting behind the open page");
    return true;`);
  const started = await act("materials", { request: { action: "pages", courseId } });
  check(started.json && await inApp('return navigator.serviceWorker.controller?.scriptURL.endsWith("?mac-run")'),
    "Starting a run moves the hidden course page to the waiting build first", JSON.stringify(started));
  const jobId = JSON.parse(started.json ?? "null");
  const { job: pipeline } = await api("POST", "/api/bridge/claim", { agents: ["claude", "codex", "antigravity"], features: ["pipeline"], notebookId: courseId }, bridge);
  check(pipeline?.id === jobId, "SwiftUI workspace uses the shared course job");
  check(pipeline.options?.model === "sonnet", "The native writing job uses the saved task exception", JSON.stringify(pipeline.options));
  await api("POST", "/api/bridge/jobs/" + jobId + "/workspace", {
    claimId: pipeline.claimId, key: "recovery", data: JSON.stringify({ primary: "Opus", reason: "Usage paused", task: "Read notes" }),
  }, bridge);
  await api("POST", "/api/bridge/jobs/" + jobId, {
    claimId: pipeline.claimId, output: "(6/149) Logic.pdf\nUsage paused · retrying 4:20 PM",
  }, bridge);
  const paused = await until(async () => (await state()).runProgress?.status === "Usage paused", 15000);
  check(!!paused, "The native sidebar shows an actual provider wait");
  await act("recoverPipeline", { jobId });
  const recovery = await until(async () => (await state()).hasSheet, 10000);
  check(!!recovery, "A waiting pipeline exposes model recovery in a native sheet");
  const control = { routing: { primary: "claude:claude:sonnet", mechanical: "primary", fallbacks: [] }, paused: true };
  await inApp("return await window.padsyncMaterials(" + JSON.stringify({action:"workspace", op:"control", jobId, courseId, control}) + ")");
  const controlRows = (await api("GET", "/api/jobs/" + jobId + "/workspace?key=control")).rows;
  check(JSON.parse(controlRows[0].data).routing.primary === control.routing.primary, "The native service can redirect the existing job");
  await act("recoverPipeline", {});
  await api("POST", "/api/jobs/" + jobId + "/workspace", { paused: false });
  await api("POST", "/api/bridge/jobs/" + jobId + "/workspace", {
    claimId: pipeline.claimId, key: "recovery", data: JSON.stringify({ primary: "Sonnet", selected: "sonnet · claude" }),
  }, bridge);
  const reading = await until(async () => {
    const view = (await state()).runProgress;
    return view?.status === "Running" && view.position === "File 6 of 149" && view.done === 5 &&
      view.file === "Logic.pdf" && view.model === "Sonnet" && !view.message;
  }, 15000);
  check(!!reading, "Resuming replaces the old pause with the model, file and finished count");
  // The last log line belongs to a different reader. Follow the active model
  // call, including its original page, even with an early study draft available.
  await api("POST", "/api/bridge/jobs/" + jobId, {
    claimId: pipeline.claimId, output: "(7/149) Deadlines.md",
  }, bridge);
  await api("POST", "/api/bridge/jobs/" + jobId + "/workspace", {
    claimId: pipeline.claimId, key: "page/cs1231/w01/reference",
    data: JSON.stringify({ state: "draft", warnings: [], page: { provisional: true, doc: "cs1231/w01/reference",
      week: 1, kind: "reference", title: "Logic", solutions: {}, html: '<section data-concept="C1"><p>Early</p></section>' } }),
  }, bridge);
  const extracted = {};
  for (const page of [17, 34]) {
    extracted["page-" + page + ".jpg"] = "Live transcription from page " + page;
    await api("POST", "/api/bridge/jobs/" + jobId + "/steps", {
      claimId: pipeline.claimId,
      steps: [{ id: "a1", phase: "maths", status: "running", agent: "claude", account: "claude", model: "sonnet",
        title: "Read the maths: Logic.pdf, pages 17, 34", createdAt: now, source: { id: "lecture-" + notebook, name: "Logic.pdf" },
        inputs: [17, 34].map(n => ({ name: "page-" + n + ".jpg", chars: 100 })), progress: JSON.stringify(extracted) }],
    }, bridge);
    const updated = await until(async () => {
      const s = await state();
      return s.originalName === "Logic.pdf" && s.originalPage === page && s.readingFile === "Logic.pdf" && s.readingExcerpt === "Page " + page;
    }, 15000);
    check(!!updated, "Original and live extraction follow Logic.pdf page " + page);
  }
  for (const phase of ["draft", "ready"]) {
    const page = { doc: "cs1231/w01/reference", week: 1, kind: "reference", title: "Logic", solutions: {},
      html: '<section data-concept="C1"><p data-source="lecture-' + notebook + '" data-source-page="2">Native page ' + phase + '</p></section>' };
    await api("POST", "/api/bridge/jobs/" + jobId + "/workspace", {
      claimId: pipeline.claimId, key: "page/" + page.doc, data: JSON.stringify({ state: phase, warnings: [], page }),
    }, bridge);
    const live = await until(async () => {
      const s = await state();
      return s.shellMode === "native" && !s.hasSheet && s.workspacePage === phase && !s.readingFile && s.originalPage === 2;
    }, 18000);
    check(!!live, "Native workspace follows " + phase + " content while the job is running");
  }
  // Block just the preview. A second call must reach SwiftUI while the first
  // page request is outstanding, and stay there when the page arrives.
  await inApp(`
    const service = window.padsyncMaterials;
    window.padsyncMaterials = Object.assign(async request => {
      if (request.op === "activityPreview")
        await new Promise(resolve => { window.releasePreview = () => { window.padsyncMaterials = service; resolve(); }; });
      return service(request);
    }, service);
    return true;`);
  await act("coursePanel", { panel: "Activity" });
  const pending = await until(() => inApp("return !!window.releasePreview"), 8000);
  check(!!pending, "AI activity requests its preview independently");
  if (pending) {
    const page = { doc: "cs1231/w01/reference", week: 1, kind: "reference", title: "Logic", solutions: {},
      html: '<section data-concept="C1"><p data-source="lecture-' + notebook + '" data-source-page="4">Updated page</p></section>' };
    await api("POST", "/api/bridge/jobs/" + jobId + "/workspace", {
      claimId: pipeline.claimId, key: "page/" + page.doc, data: JSON.stringify({ state: "ready", warnings: [], page }),
    }, bridge);
    await api("POST", "/api/bridge/jobs/" + jobId + "/steps", {
      claimId: pipeline.claimId,
      steps: [{ id: "a2", phase: "write", status: "running", agent: "claude", account: "claude", model: "sonnet",
        title: "Writing the draft", createdAt: now + 1 }],
    }, bridge);
    const updated = await until(async () => (await state()).activitySteps.join() === "a1,a2", 8000);
    check(!!updated, "AI activity updates the event list while the preview is blocked");
    await inApp("window.releasePreview(); delete window.releasePreview; return true;");
    const restored = await until(async () => {
      const s = await state();
      return s.workspacePage === "ready" && s.originalPage === 4 && s.activitySteps.join() === "a1,a2";
    });
    check(!!restored, "The delayed page keeps the newer activity");
  }
  if (process.env.SHOTS) {
    for (const panel of ["Activity", "Inspector", "Run log", "Settings"]) {
      await act("coursePanel", { panel });
      await snapshot("sources-" + panel.toLowerCase().replace(" ", "-"), { width: 1280, height: 850 });
      if (panel === "Inspector") await snapshot("sources-inspector-short", { width: 960, height: 480 });
    }
    await act("coursePanel", { panel: "Pipeline" });
  }
  await api("POST", "/api/jobs/" + jobId + "/cancel", {});
  await act("open", { path: "/sources?course=" + courseId });

  // Switch to Web Mode and verify live padsyncMacNative PDFKit + Quartz bridge over WKScriptMessageHandlerWithReply.
  const webMode = await act("shell", { mode: "web" });
  check(webMode.shellMode === "web", "switches cleanly to Web Mode");
  const bridgeReady = await until(() => inApp(`return location.origin === ${JSON.stringify(BASE)} && !!window.webkit?.messageHandlers?.padsyncMacNative`).catch(duringNavigation), 30_000);
  check(!!bridgeReady, "padsyncMacNative bridge is live in WKWebView");

  const roundTrip = await inApp(`
    const h = window.webkit.messageHandlers.padsyncMacNative;
    const exported = await h.postMessage({
      op: "exportVectorPdf",
      pages: [{
        width: 1376,
        height: 1100,
        template: "dots",
        strokes: [{ tool: "pen", color: "#111827", size: 3.2, pts: [60, 80, 0.5, 0, 0, 0, 260, 140, 0.7, 0, 0, 12] }],
        texts: [{ x: 60, y: 40, w: 400, text: "Hello Quartz Native Vector PDF", fontSize: 20, color: "#111827" }],
        images: []
      }]
    });
    if (!exported?.pdfBase64) return { ok: false, step: "export" };
    const extracted = await h.postMessage({
      op: "extractPdf",
      pdfBase64: exported.pdfBase64,
      includePreview: false
    });
    return {
      ok: extracted?.pages?.length === 1 && extracted.pages[0].text.includes("Hello Quartz Native Vector PDF"),
      shaLen: extracted?.sha256?.length ?? 0,
      pageCount: extracted?.pages?.length ?? 0,
      text: extracted?.pages?.[0]?.text?.trim() ?? ""
    };
  `);
  check(roundTrip?.ok === true && roundTrip?.shaLen === 64, "live WKWebView -> Quartz exportVectorPdf -> PDFKit extractPdf round-trip succeeded", JSON.stringify(roundTrip));
}

const file = path.join(work, "notes.html");
writeFileSync(file, `<!doctype html><html><head><title>Mac app check</title><meta name="padsync-doc" content="check/mac-app-${Date.now()}"></head><body>${[1, 2].map((i) => `<section data-concept="K${i}"><h2>Board ${i}</h2>${"<p>Lorem ipsum dolor sit amet. </p>".repeat(20)}</section>`).join("")}</body></html>`);

let app, ipad;
// A cancelled check must never leave its Debug window running.
const stopApp = () => app?.kill("SIGTERM");
process.on("exit", stopApp);
const interrupt = () => process.exit(130);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, interrupt);
try {
  const socket = createServer().listen(Number(process.env.CONTROL_PORT ?? 0), "127.0.0.1");
  await once(socket, "listening");
  PORT = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const launchMac = async () => {
    app = spawn(binary, ["-nativeShell", "-testControlPort", String(PORT), "-noBridgeMenu", "-ApplePersistenceIgnoreState", "YES",
      "-padsync.mac.showChat", "YES",
      // As the window was last left, so every run checks and photographs the same size.
      "-NSWindow Frame padSync.check", `0 0 ${OPENS.width} ${OPENS.height} 0 0 1728 1084 `], {
      // The bridge set-up below writes its config here, never to ~/.config/padsync.
      env: { ...process.env, PADSYNC_TEST_BASE_URL: BASE, PADSYNC_TEST_SESSION: sessionToken(), PADSYNC_TEST_HOME: work, PADSYNC_BRIDGE_CONFIG: path.join(work, "bridge.json") },
      stdio: ["ignore", "ignore", "pipe"],
    });
    app.stderr.on("data", (d) => { if (process.env.DEBUG) process.stderr.write(d); });
    app.once("exit", (code, signal) => {
      exited.abort(new Error(`Debug app pid ${app.pid} exited (${signal ?? "code " + code}) on control port ${PORT}`));
    });
    await once(app, "spawn");
    let lastError;
    const up = await until(async () => {
      exited.signal.throwIfAborted();
      try { return (await ctl("GET", "/health")).ok; }
      catch (error) { exited.signal.throwIfAborted(); lastError = error; return false; }
    }, 30_000, 25);
    if (!up) throw new Error(`Debug control startup timed out: ${lastError?.message ?? PORT}`);
  };
  const setupIpad = async () => {
    ipad = await openIpad();
    const notebook = await importFile(ipad.page, file);
    await until(() => ipad.page.$("[data-section-id]"), 20_000, 25);

    // The chat a reply will stream into: a thread for this notebook, its turn claimed by the "bridge".
    // Made before the app opens the notebook, so its chat list has it (the list refreshes every 30 s).
    const { token: bridge } = await api("POST", "/api/tokens", { name: "Mac app check bridge" });
    // A title of this run's own: the local Worker keeps earlier runs' chats, which the switcher lists too.
    const title = `Mac app check ${Date.now()}`;
    const { thread } = await api("POST", "/api/chat/threads", { notebookId: notebook, agent: "claude", title });
    const { turn } = await api("POST", `/api/chat/threads/${thread.id}/turns`, { question: "Why does it converge?", files: [], uploads: [] });
    const { job } = await api("POST", "/api/bridge/claim", { agents: ["claude", "codex", "antigravity"], features: ["chat"], notebookId: notebook }, bridge);
    check(job?.id === turn.jobId, "the played bridge claims the turn");

    const sections = (await rows(ipad.page, notebook, "section")).sort((a, b) => a.data.order - b.data.order);
    const proposeCard = async () => {
      const stamp = `${String(Date.now()).padStart(13, "0")}-0000-maccheck`;
      await api("POST", "/api/sync", { since: 0, events: [], changes: [{ id: `card-maccheck-${Date.now()}`, kind: "card", notebookId: notebook, parentId: sections[0].id, hlc: stamp, deleted: 0, data: { status: "pending", type: "basic", front: "Why does it converge?", back: "Geometric terms.", createdAt: Date.now() } }] });
    };
    await proposeCard();
    return { notebook, bridge, title, job, sections, proposeCard };
  };
  const [{ notebook, bridge, title, job, sections, proposeCard }] = await Promise.all([setupIpad(), launchMac()]);

  await nativeShell(notebook, bridge);
  const imported = await importedPdfs();

  // 1. The app shows the web app, signed in, as the Mac app: never taken for the iPad app.
  await act("open", { path: `/notebook?id=${notebook}` });
  const opened = await until(() => inApp(`return !!document.querySelector("[data-section-id]")`).catch(duringNavigation), 40_000);
  check(!!opened, "the app opens the notebook in the web editor, signed in", opened ? `${opened.ms} ms` : "no page after 40 s");
  const who = await inApp(`return { mac: !!window.padsyncMac, awake: window.padsyncMac?.awake, ipadHandler: !!window.webkit?.messageHandlers?.padsync, native: !!window.padsyncNative }`);
  check(who.mac && who.awake && !who.ipadHandler && !who.native, "the page knows it's in the Mac app, and nothing of the iPad app's switches on", JSON.stringify(who));
  const s0 = await state();
  check(s0.occlusionSwitch, "WebKit's occlusion switch is there to turn off");
  const offline = await until(() => inApp(`return !!navigator.serviceWorker?.controller && (await caches.keys()).some((k) => k.startsWith("padsync-build-"))`).catch(duringNavigation), 60_000);
  check(!!offline, "the web app's offline copy installs in the app", offline ? `${offline.ms} ms` : "no service worker after 60 s");

  // Open that chat in the app's side panel: the Chat tab, then the thread from the switcher.
  const chatOpen = await until(() => inApp(`
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => /^chat$/i.test(t.textContent.trim()));
    if (!tab) { document.querySelector('[aria-label="Toggle side panel"]')?.click(); return false; }
    if (tab.getAttribute("aria-selected") !== "true") { tab.click(); return false; }
    if (document.querySelector("[data-chat-switcher] > button")?.textContent.includes(${JSON.stringify(title)})) return true;
    const item = [...document.querySelectorAll('[role="dialog"] button')].find((e) => e.textContent.includes(${JSON.stringify(title)}));
    if (item) { item.click(); return false; }
    if (document.querySelector('[role="dialog"]')) return false; // the list is still loading
    document.querySelector("[data-chat-switcher] > button")?.click();
    return false;`).catch(duringNavigation), 30_000);
  check(!!chatOpen, "the app's side panel shows the chat");

  // 2. Parked: the window is out of sight but the page stays awake and isn't shown.
  await act("park");
  const parked = await state();
  check(parked.parked && parked.alpha === 0 && !parked.key && !parked.miniaturized, "Minimize parks the window instead", JSON.stringify({ parked: parked.parked, alpha: parked.alpha, key: parked.key }));
  const page = await inApp(`return { visibility: document.visibilityState, covered: window.padsyncCovered === true, focused: window.padsyncMacFocused }`);
  check(page.covered && page.focused === false, "the page is told it's covered and not focused", JSON.stringify(page));

  if (PARK_MS) console.log(`  parked for ${Math.round(PARK_MS / 60_000)} min…`);
  for (let left = PARK_MS; left > 0; left -= 60_000) {
    await delay(Math.min(60_000, left), undefined, { signal: exited.signal });
    if (left > 60_000) console.log(`  …${Math.round((left - 60_000) / 60_000)} min to go`);
  }

  // 3. The iPad's stroke reaches the parked app at once, not when it's next shown.
  const before = new Set((await appRows(notebook, "stroke")).map((r) => r.id));
  await ipad.page.keyboard.press("p");
  await drag(ipad.page, 200);
  const t0 = Date.now();
  const got = await until(async () => (await appRows(notebook, "stroke")).find((r) => !before.has(r.id) && !r.deleted), 30_000);
  check(!!got && got.ms < 15_000, `the iPad's stroke reaches the app while it's parked`, got ? `${Date.now() - t0} ms after the pen lifted` : "not within 30 s");

  // 4. A reply streams into the parked window, and its end is a notification.
  await api("POST", `/api/bridge/jobs/${job.id}`, { output: "It converges because" }, bridge);
  const partial = await until(() => inApp(`return document.body.innerText.includes("It converges because")`), 10_000);
  check(!!partial, "partial reply is visible before completion");
  await api("POST", `/api/bridge/jobs/${job.id}`, { status: "done", output: "It converges because the terms shrink geometrically." }, bridge);
  const streamed = await until(() => inApp(`return document.body.innerText.includes("shrink geometrically")`), 20_000);
  check(!!streamed, "the reply streams into the parked window", streamed ? `${streamed.ms} ms` : "not within 20 s");
  const replied = await until(async () => (await state()).notices.find((n) => n.kind === "reply" && n.id === `reply-${job.id}`), 10_000);
  check(!!replied, "the finished reply asks for a notification", replied ? `"${replied.value.title}: ${replied.value.body}"` : "none");

  if (audio) {
    // Dialogue mode plays the AI's voice on the Mac while you look at the iPad: sound with no click,
    // even with the window parked.
    const parkedAudio = await inApp(AUDIO_PROBE);
    check(parkedAudio.played && parkedAudio.advanced, "audio plays with no click while the window is parked", JSON.stringify(parkedAudio));
  }

  // 5. A card proposed on another device: the Dock badge counts it, and it's a notification.
  const previous = await state();
  await proposeCard();
  const badged = await until(async () => (await state()).badge > previous.badge, 20_000);
  const s5 = await state();
  check(!!badged && s5.dockBadge === String(s5.badge), "the Dock badge counts the card waiting for approval", `badge ${s5.badge}, Dock "${s5.dockBadge}"`);
  check(s5.notices.slice(previous.notices.length).some((n) => n.kind === "cards" && n.path === "/cards?tab=approve"), "the new card is a notification that opens the approval queue");

  // 6. Shown again, it's already up to date: nothing to catch up.
  await act("present");
  const shown = await state();
  const after = await inApp(`return { visibility: document.visibilityState, covered: window.padsyncCovered === true }`);
  check(!shown.parked && shown.alpha === 1 && after.visibility === "visible" && !after.covered, "the Dock icon brings it back, shown", JSON.stringify(after));

  if (audio) {
    // Audio start, shown: the app against a WebKit browser (dialogue latency's "audio_start" step,
    // docs/developer/09-chat-and-voice.md). The browser needs a click first; the app doesn't.
    const appStarts = [];
    for (let i = 0; i < 7; i++) {
      const r = await inApp(AUDIO_PROBE);
      if (r.played && r.startMs !== null) appStarts.push(r.startMs);
    }
    let browserStarts = [];
    let browser;
    try {
      const { webkit } = await import("playwright-core");
      browser = await webkit.launch();
      const p = await (await browser.newContext()).newPage();
      await p.goto(BASE + "/doc");
      await p.mouse.click(10, 10);
      for (let i = 0; i < 7; i++) {
        const r = await p.evaluate(`(async () => { ${AUDIO_PROBE} })()`);
        if (r.played && r.startMs !== null) browserStarts.push(r.startMs);
      }
    } catch (e) {
      browserStarts = [];
      console.log(`  (no WebKit browser to compare with: ${e.message.split("\n")[0]})`);
    } finally {
      await browser?.close();
    }
    const appMs = appStarts.length ? median(appStarts) : null, browserMs = browserStarts.length ? median(browserStarts) : null;
    check(appStarts.length === 7, "audio starts every time with no click", `median ${appMs} ms from play() to sound`);
    if (browserMs === null) console.log("- audio start against a WebKit browser: skipped (npx playwright-core install webkit)");
    else check(appMs <= browserMs + 20, "audio starts as fast as in a WebKit browser", `app median ${appMs} ms, WebKit ${browserMs} ms`);
  }

  // 7. Links: padsync:// opens screens and notebooks at a page.
  await act("link", { url: "padsync://cards" });
  const atCards = await until(async () => new URL((await state()).url).pathname === "/cards", 10_000);
  check(!!atCards, "padsync://cards opens Cards");
  await act("link", { url: `padsync://notebook/${notebook}?section=${sections[1].id}` });
  const atPage = await until(async () => {
    const u = new URL((await state()).url);
    return u.pathname === "/notebook" && u.searchParams.get("id") === notebook && u.hash === `#section-${sections[1].id}`;
  }, 10_000);
  check(!!atPage, "padsync://notebook/<id>?section=<id> opens the notebook at that page");

  // 8. The bridge, set up from the app with no token pasted: the page makes the token, `setup` gets
  // it on stdin. Its config goes to this run's folder, and `install` is skipped: it would replace
  // this Mac's real launchd agent.
  const existing = new Set((await api("GET", "/api/tokens")).tokens.map((t) => t.id));
  const setUp = await act("bridgeSetUp", { repository: root });
  check(setUp.ok && setUp.authOk, "the app sets up a bridge from nothing, its token made by the page", setUp.ok ? setUp.summary.join(" · ") : `${setUp.title}: ${setUp.detail}`);
  const { tokens } = await api("GET", "/api/tokens");
  const made = tokens.find((t) => !existing.has(t.id) && / bridge$/.test(t.name));
  check(!!made, "bridge setup issued a new token");
  if (made) await api("DELETE", `/api/tokens/${made.id}`);
  const revoked = await act("bridgeStatus", { repository: root });
  check(revoked.health === "tokenRejected" && revoked.summary?.[0] === "This Mac's sign-in was rejected", "revoking its token in Settings shows in the bridge's status", revoked.summary?.slice(0, 2).join(" · "));
  const back = await act("shell", { mode: "native" });
  check(back.shellMode === "native", "switches back to Native Shell");

  // A schedule wake starts a parked app in its own test profile. The debug build
  // uses a nonpersistent store, so seed its local schedule and reload the page.
  const listener = createServer().listen(0,"127.0.0.1");
  await once(listener,"listening");
  const wakePort = listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  const wake = spawn(binary, ["-nativeShell","-courseWake","-testControlPort",String(wakePort),"-noBridgeMenu","-ApplePersistenceIgnoreState","YES"], {
    env:{...process.env,PADSYNC_TEST_BASE_URL:BASE,PADSYNC_TEST_SESSION:sessionToken(),PADSYNC_BRIDGE_CONFIG:path.join(work,"wake.json")},
    stdio:"ignore"
  });
  const originalPort = PORT;
  try {
    PORT = wakePort;
    let wakeStatus = {};
    const parked = await until(async()=>{
      if (wake.exitCode !== null || wake.signalCode)
        throw new Error("Scheduled-wake check exited " + (wake.signalCode ?? wake.exitCode));
      const s=await state().catch(e=>{ wakeStatus={ error: e.cause?.code ?? e.message }; });
      if (s) wakeStatus = { parked:s.parked, key:s.key, alpha:s.alpha, web:s.webStarted, url:s.url };
      return s?.parked && !s.key && s.alpha === 0 && s.webStarted && (await inApp('return location.protocol.startsWith("http") && document.readyState==="complete"').catch(duringNavigation));
    },30000,25);
    check(!!parked,"schedule wake starts the signed-in workspace without showing the window", parked ? "" : JSON.stringify(wakeStatus));
    if(parked){
      const courseId = "course-"+notebook;
      // A new nonpersistent profile can finish loading the document before the first
      // sync has populated IndexedDB. The scheduler reads the folder from that store.
      const synced = await until(() => appRows(courseId, "folder")
        .then(rows => rows.some(row => row.id === courseId && !row.deleted)).catch(duringNavigation), 30000);
      check(!!synced, "the parked workspace has the scheduled course before reload");
      const before = new Set((await api("GET","/api/jobs?notebookId="+courseId)).jobs.map(j=>j.id));
      await inApp(`localStorage.setItem(${JSON.stringify("padsync.pipeline.daily."+courseId)},JSON.stringify("00:00"));setTimeout(()=>location.reload(),50);return true`);
      const scan = await until(async()=> (await api("GET","/api/jobs?notebookId="+courseId)).jobs.find(j=>!before.has(j.id) && j.kind==="sources"),85000);
      const stillParked = (await state()).parked;
      check(!!scan && stillParked,"a parked wake submits the due course scan", scan ? "" : await inApp(`
        const key = ${JSON.stringify("padsync.pipeline.daily."+courseId)};
        return JSON.stringify({ time: localStorage.getItem(key), last: localStorage.getItem(key+".last"),
          note: localStorage.getItem(${JSON.stringify("padsync.course.notes."+courseId)}) });
      `));
      if(scan) await api("POST","/api/jobs/"+scan.value.id+"/cancel",{});
      await act("present");
      const opened = await state();
      check(!opened.parked && opened.alpha === 1, "an explicit open restores the scheduled window");
    }
  } finally {
    PORT=originalPort;
    if(wake.pid && wake.exitCode===null && !wake.signalCode){
      const closed=once(wake,"exit");
      wake.kill("SIGTERM");
      const timer=setTimeout(()=>wake.kill("SIGKILL"),3000);
      await closed;
      clearTimeout(timer);
    }
  }

  // Add a scanned original after launch. Only the native Mac has the file.
  const course = "course-" + notebook, source = "original-" + notebook;
  const folder = path.join(work, "padSync", "Courses", "CS1231", "Week 2");
  const bytes = pdf("Course original " + notebook), fingerprint = createHash("sha256").update(bytes).digest("hex");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "Notes.PDF"), bytes);
  const now = Date.now();
  await api("POST", "/api/sync", { since: 0, events: [], changes: [{
    id: source, kind: "source", notebookId: course, parentId: "", deleted: 0, hlc: `${now}-0001-maccheck`,
    data: { name: "Notes.PDF", path: "Week 2/Notes.PDF", size: bytes.length, state: "new", class: "readable", origin: "folder",
      fingerprint, modifiedAt: now, addedAt: now, seenAt: now },
  }] });
  const stored = await until(async () => {
    const res = await fetch(`${BASE}/api/pdfs?id=source-${fingerprint}`, { headers: { cookie: `padsync_session=${sessionToken()}` } });
    return res.ok && (await res.json()).sha256 === fingerprint;
  }, 20_000);
  check(!!stored, "Mac automatically uploads the scanned PDF without processing the course");
  await closeApp();
  await opensOnIpad(imported);
  if (stored) {
    await ipad.page.goto(`${BASE}/sources?course=${course}`);
    await ipad.page.getByLabel("Original file", { exact: true }).selectOption(source, { timeout: 20_000 });
    const preview = ipad.page.locator("[data-pdf-preview] canvas").first();
    await preview.waitFor({ state: "attached", timeout: 20_000 });
    check(await preview.evaluate(canvas => canvas.width > 0), "a signed-in tablet reads the course PDF with the Mac closed");
  }
} finally {
  await closeApp();
  process.off("exit", stopApp);
  for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, interrupt);
  rmSync(work, { recursive: true, force: true });
  // The Debug app keeps PDF files where the installed app does: remove this run's own.
  for (const id of macPdfs) rmSync(path.join(os.homedir(), "Library/Application Support/pdfs", `${id}.pdf`), { force: true });
  await ipad?.close();
}
if (failures.length) {
  console.log(`\n${failures.length} failed`);
  process.exitCode = 1;
}
