// The three-store harness (FT-001…FT-004): the real native app in an iPad simulator (SQLite, GRDB,
// PencilKit, SyncEngine, SyncSocket) and a signed-in Mac Chromium (Dexie, InkController, web sync)
// against a local Worker with a room of its own, each device behind its own fault proxy.
//
//   const h = await harness();      // builds and launches everything; h.close() tears it all down
//   h.ipad.action("drawStroke", {…}); h.mac.page; h.compare(notebookId)
//
// Needs macOS with Xcode and an iPad simulator, `npm run build` done, and worker/.dev.vars (README.md).
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { compareStores } from "./compare.mjs";
import { chrome, sessionToken, until, wait } from "./devices.mjs";
import { faultProxy } from "./fault-proxy.mjs";
import { acquireSimulator } from "./sim-pool.mjs";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const ios = path.join(repo, "ios");

export { until, wait };

/** Prints ✓/✗ lines and collects failures; `done()` exits non-zero when any check failed. */
export function checker() {
  const failures = [];
  return {
    check(ok, what, detail = "") {
      console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
      if (!ok) failures.push(what);
      return ok;
    },
    failures,
    done() {
      if (failures.length) {
        console.log(`\n${failures.length} failed`);
        process.exitCode = 1;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The Worker: a room of its own (a fresh state directory), restartable from a saved copy.

export const freePort = () => new Promise((ok) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
});

/** Starts scripts/two-device/serve.mjs on `port` with its state in `stateDir`. */
export async function startWorker({ port, stateDir }) {
  const vitePort = await freePort();
  const workerBuilt = process.env.PADSYNC_WORKER_BUILT ?? (existsSync(path.join(repo, "worker/dist")) ? "1" : "0");
  const proc = spawn(process.execPath, [path.join(repo, "scripts/two-device/serve.mjs")], {
    env: { ...process.env, PORT: String(port), PADSYNC_VITE_PORT: String(vitePort), PADSYNC_STATE_DIR: stateDir, PADSYNC_WORKER_BUILT: workerBuilt },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  proc.stdout.on("data", (c) => { out += c; });
  proc.stderr.on("data", (c) => { out += c; });
  const up = await until(async () => {
    if (proc.exitCode !== null) throw new Error(`the Worker exited: ${out}`);
    try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; }
  }, 180_000, 25);
  if (!up) throw new Error(`the Worker never came up on ${port}: ${out}`);
  return {
    port,
    stop: () => new Promise((ok) => {
      if (proc.exitCode !== null) return ok();
      proc.once("exit", () => ok());
      proc.kill("SIGTERM");
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// The native app in a simulator.

/** Builds the Debug app for the simulator (once per run) and returns the .app's path. Signed ad hoc,
 *  not unsigned: the simulator then honours its entitlements (the app group the Share inbox uses).
 *  Uses unified ios/build DerivedData across the repo. */
export function buildApp(udid, derived = path.join(ios, "build")) {
  execFileSync(process.execPath, [path.join(repo, "scripts/xcodegen-if-stale.mjs"), "ios"], { cwd: repo, stdio: "inherit" });
  const log = path.join(derived, "build.log");
  mkdirSync(derived, { recursive: true });
  try {
    execFileSync("sh", ["-c", `exec "${repo}/scripts/apple-build.sh" build -project PadSync.xcodeproj -scheme PadSync -configuration Debug -destination "platform=iOS Simulator,id=${udid}" CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= ONLY_ACTIVE_ARCH=YES ARCHS=arm64 COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf -derivedDataPath "${derived}" > "${log}" 2>&1`], { cwd: ios, stdio: "ignore" });
  } catch {
    throw new Error(`xcodebuild failed; see ${log}`);
  }
  return path.join(derived, "Build/Products/Debug-iphonesimulator/padSync.app");
}

const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * The native app, fresh (uninstalled and installed again, so its store starts empty), launched
 * against `base` with `session`, its control server on a free port. `relaunch()` terminates it and
 * launches it again on the same store (a cold reopen).
 */
export async function launchNative({ udid, app, base, session, fresh = true, args = [] }) {
  const bundle = execFileSync("plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(app, "Info.plist")], { encoding: "utf8" }).trim();
  try { simctl("boot", udid); } catch { /* already booted */ }
  simctl("bootstatus", udid, "-b");
  if (fresh) {
    // Never silently continue on top of a previous scenario's database.
    try { simctl("uninstall", udid, bundle); } catch (error) {
      if (simctl("listapps", udid).includes(`"${bundle}"`)) throw error;
    }
    simctl("install", udid, app);
  }
  let port = await freePort();
  let currentSession = session;
  const launch = async (extra = args) => {
    port = await freePort();
    execFileSync("xcrun", ["simctl", "launch", "--terminate-running-process", udid, bundle, "-testControlPort", String(port), ...extra], {
      env: { ...process.env, SIMCTL_CHILD_PADSYNC_TEST_BASE_URL: base, SIMCTL_CHILD_PADSYNC_TEST_SESSION: currentSession ?? "" },
      stdio: "ignore",
    });
    const up = await until(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
    }, 60_000, 25);
    if (!up) throw new Error("the native app's control server never answered");
  };
  await launch();
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`native ${method} ${p} ${body?.type ?? ""}: ${json.error ?? res.status}`);
    return json;
  };
  return {
    bundle,
    /** The control server's port (changes on each launch). */
    get port() { return port; },
    health: () => call("GET", "/health"),
    state: (notebookId) => call("GET", `/state${notebookId ? `?notebookId=${encodeURIComponent(notebookId)}` : ""}`),
    rows: async (notebookId) => (await call("GET", `/state?notebookId=${encodeURIComponent(notebookId)}`)).rows,
    rendered: (sectionId) => call("GET", `/rendered?sectionId=${encodeURIComponent(sectionId)}`),
    action: (type, rest = {}) => call("POST", "/action", { type, ...rest }),
    /** Terminates the app and launches it again on the same store. */
    relaunch: async (extra = args) => {
      await launch(extra);
    },
    terminate: () => { try { simctl("terminate", udid, bundle); } catch { /* not running */ } },
    setLaunchSession: (s) => { currentSession = s; },
  };
}

// ---------------------------------------------------------------------------------------------
// The Mac: Chromium on a persistent profile (closing and reopening it is a cold reopen).

export async function openMac({ base, session, profile }) {
  const ctx = await chromium.launchPersistentContext(profile, { executablePath: chrome(), headless: !process.env.HEADED, viewport: { width: 1512, height: 945 } });
  await ctx.addCookies([{ name: "padsync_session", value: session, url: base }]);
  // The editor's harness hook (NotebookEditor.tsx), on for this profile only.
  await ctx.addInitScript(() => { try { localStorage.setItem("padsync.testHooks", "1"); } catch { /* no storage */ } });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.error(`[mac] page error: ${e.message}`));
  return { ctx, page };
}

/** Every row of a notebook in the Mac's IndexedDB (the handle closed after). */
export const readIndexedDb = (page, notebookId) => page.evaluate((nb) => new Promise((ok, fail) => {
  const r = indexedDB.open("padsync");
  r.onerror = () => fail(r.error);
  r.onsuccess = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains("entities")) { db.close(); return ok([]); }
    const q = db.transaction("entities", "readonly").objectStore("entities").index("[notebookId+kind]").getAll(IDBKeyRange.bound([nb], [nb, []]));
    q.onsuccess = () => { db.close(); ok(q.result); };
    q.onerror = () => { db.close(); fail(q.error); };
  };
}), notebookId);

/** Every row of a notebook in the Worker's room, read through the snapshot API page by page. */
export async function readWorker(base, session, notebookId) {
  const out = [];
  let after = 0;
  for (let i = 0; i < 1000; i++) {
    const res = await fetch(`${base}/api/sync/snapshot?after=${after}`, { headers: { cookie: `padsync_session=${session}` } });
    if (!res.ok) throw new Error(`snapshot ${res.status}`);
    const page = await res.json();
    for (const r of page.changes) if (r.notebookId === notebookId) out.push(r);
    if (page.done || page.after === after) break;
    after = page.after;
  }
  return out;
}

/** Draws a pen stroke on the Mac's section `sectionId` with the mouse, through the InkController;
 *  x0, x1 and y are fractions of the section's box on screen. */
export async function macDraw(page, sectionId, { x0 = 0.55, x1 = 0.8, y = 0.5, steps = 10 } = {}) {
  await page.keyboard.press("P");
  const box = await page.locator(`[data-section-id="${sectionId}"]`).boundingBox();
  if (!box) throw new Error(`section ${sectionId} isn't on the Mac's screen`);
  const sx = box.x + box.width * x0, ex = box.x + box.width * x1, sy = box.y + box.height * y;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(sx + ((ex - sx) * i) / steps, sy + Math.sin(i / 3) * 18);
    await wait(5);
  }
  await page.mouse.up();
}

/** Selects strokes on the Mac by id (the editor's harness hook) and runs `fn(controller)` on them. */
export async function macEditSelection(page, sectionId, ids, edit) {
  await until(() => page.evaluate(() => !!window.__padsyncEditor), 15_000);
  const ok = await page.evaluate(([s, i]) => window.__padsyncEditor.select(s, i), [sectionId, ids]);
  if (!ok) throw new Error(`the Mac couldn't select ${ids} on ${sectionId}`);
  await page.evaluate(edit);
  await page.evaluate(() => window.__padsyncEditor.controller.setSelection(null));
}

// ---------------------------------------------------------------------------------------------
// Everything together.

/**
 * Starts a Worker with a fresh room, a fault proxy for each device, the native app (built unless
 * APP is given) and the Mac. `close()` stops them all and removes the room and profiles.
 */
export async function harness({ nativeArgs = [], sim: providedSim = null } = {}) {
  const sim = providedSim ?? await acquireSimulator();
  const ownsSim = !providedSim;
  try {
    return await startHarness(sim, nativeArgs, ownsSim);
  } catch (error) {
    if (ownsSim) sim.release();
    throw error;
  }
}

async function startHarness(sim, nativeArgs, ownsSim) {
  const work = mkdtempSync(path.join(os.tmpdir(), "padsync-harness-"));
  const stateDir = path.join(work, "state");
  const emptyDir = path.join(work, "room-empty");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(emptyDir, { recursive: true });
  const session = sessionToken();
  const workerPort = await freePort();
  // Start proxies, Worker, app build (if needed), and Chromium in parallel.
  const [ipadProxy, macProxy] = await Promise.all([
    faultProxy({ name: "ipad", target: workerPort, cookie: `padsync_session=${session}` }),
    faultProxy({ name: "mac", target: workerPort }),
  ]);
  const ipadBase = `http://127.0.0.1:${ipadProxy.port}`;
  const macBase = `http://127.0.0.1:${macProxy.port}`;
  let worker = null;
  let mac = null;
  let ipad = null;
  const cleanup = [() => ipadProxy.close(), () => macProxy.close()];
  try {
    return await assemble();
  } catch (e) {
    for (const f of cleanup.reverse()) await f().catch(() => {});
    if (worker) await worker.stop();
    rmSync(work, { recursive: true, force: true });
    throw e;
  }
  async function assemble() {
  const { udid } = sim;
  console.log(`harness: room ${stateDir}, Worker :${workerPort}, iPad via :${ipadProxy.port}, Mac via :${macProxy.port}, simulator ${udid}`);
  let profileSeq = 0;
  let profile = path.join(work, "mac-profile");
  const appPromise = Promise.resolve().then(() => process.env.APP ?? buildApp(udid));
  const workerPromise = startWorker({ port: workerPort, stateDir });
  const macPromise = openMac({ base: macBase, session, profile });
  const [builtApp, startedWorker, openedMac] = await Promise.all([appPromise, workerPromise, macPromise]);
  worker = startedWorker;
  mac = openedMac;
  cleanup.push(() => mac.ctx.close().catch(() => {}));
  const app = builtApp;
  ipad = await launchNative({ udid, app, base: ipadBase, session, args: nativeArgs });
  cleanup.push(async () => ipad.terminate());
  let snapshots = 0;
  let emptyApiSnap = null;
  try {
    const res = await fetch(`http://127.0.0.1:${worker.port}/api/__test/snapshot`, {
      method: "GET",
      headers: { cookie: `padsync_session=${session}` },
    });
    if (res.ok && (res.headers.get("content-type") ?? "").includes("application/json")) {
      emptyApiSnap = await res.json();
    }
  } catch { /* fallback to directory snapshot */ }

  const h = {
    work, session, udid, app, ipad, ipadProxy, macProxy, macBase, ipadBase,
    get mac() { return mac; },
    get workerPort() { return worker.port; },
    /** Closes the Mac's browser and opens it again on the same profile (IndexedDB kept). */
    async reopenMac() {
      await mac.ctx.close();
      mac = await openMac({ base: macBase, session, profile });
      return mac;
    },
    /** All three stores' rows for a notebook, and how they compare. */
    async compare(notebookId, opts) {
      const [sqlite, indexeddb, workerRows] = await Promise.all([ipad.rows(notebookId), readIndexedDb(mac.page, notebookId), readWorker(macBase, session, notebookId)]);
      const result = compareStores({ sqlite, indexeddb, worker: workerRows }, opts);
      if (!result.ok) writeFileSync(path.join(work, `mismatch-${Date.now()}.json`), JSON.stringify({ result, sqlite, indexeddb, worker: workerRows }, null, 1));
      return result;
    },
    /** Waits until the three stores agree on the notebook (or `ms` passes); the last comparison. */
    async converge(notebookId, ms = 30_000, opts) {
      let last = null;
      const got = await until(async () => { last = await h.compare(notebookId, opts); return last.ok; }, ms);
      return got ? { ...last, ms: got.ms } : last;
    },
    /** Copies the room's state as it is now (fast API snapshot when supported, else Worker restart). */
    async snapshotRoom() {
      try {
        const res = await fetch(`http://127.0.0.1:${worker.port}/api/__test/snapshot`, {
          method: "GET",
          headers: { cookie: `padsync_session=${session}` },
        });
        if (res.ok && (res.headers.get("content-type") ?? "").includes("application/json")) {
          return { type: "api", data: await res.json() };
        }
      } catch { /* fallback below */ }
      const dir = path.join(work, `room-${++snapshots}`);
      await worker.stop();
      cpSync(stateDir, dir, { recursive: true });
      worker = await startWorker({ port: workerPort, stateDir });
      return dir;
    },
    /** Puts the room back to a snapshot behind the connected devices, as a restore from backup would. */
    async restoreRoom(snap) {
      if (snap && typeof snap === "object" && snap.type === "api") {
        const res = await fetch(`http://127.0.0.1:${worker.port}/api/__test/restore`, {
          method: "POST",
          headers: { cookie: `padsync_session=${session}`, "content-type": "application/json" },
          body: JSON.stringify(snap.data),
        });
        if (!res.ok) throw new Error(`POST /api/__test/restore failed: ${res.status}`);
        ipadProxy.dropSocket();
        macProxy.dropSocket();
        return;
      }
      await worker.stop();
      rmSync(stateDir, { recursive: true, force: true });
      cpSync(snap, stateDir, { recursive: true });
      worker = await startWorker({ port: workerPort, stateDir });
    },
    /** Resets the warm harness cleanly for the next scenario without reinstalling the iPad app. */
    async resetForNextScenario() {
      ipadProxy.setOffline(false);
      ipadProxy.clearFaults();
      ipadProxy.clearLog();
      macProxy.setOffline(false);
      macProxy.clearFaults();
      macProxy.clearLog();
      await h.restoreRoom(emptyApiSnap ? { type: "api", data: emptyApiSnap } : emptyDir);
      const reset = await ipad.action("resetStore", { session });
      if (reset.needsRelaunch) await ipad.relaunch();
      await mac.ctx.close().catch(() => {});
      profile = path.join(work, `mac-profile-${++profileSeq}`);
      mac = await openMac({ base: macBase, session, profile });
      snapshots = 0;
    },
    async close() {
      try {
        ipad.terminate();
        await mac.ctx.close().catch(() => {});
        await ipadProxy.close();
        await macProxy.close();
        await worker.stop();
        if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
      } finally {
        if (ownsSim) sim.release();
      }
    },
  };
  return h;
  }
}
