#!/usr/bin/env node
// In-place upgrade from a hybrid build (plan 12.1, §7.12 step 10): an old build of the app, with
// its web screens, writes into its own persistent WebKit storage through the web app's own Dexie
// database (upgrade-seed.ts); the current build is then installed over it, no uninstall, killed
// at several points of its first launch, and launched again. What the web screens kept only on
// that device must be in the native store exactly once, with its stamps; nothing else may be.
//
//   node scripts/two-device/upgrade.mjs [--from <commit>] [--simulator <udid>]
//
// --from: the hybrid build to upgrade from (default: the last one, before the web screens left).
// Needs macOS with Xcode and an iPad simulator. Offline throughout: no Worker, no sign-in, so this
// is also the "offline upgrade" case; the imported rows wait, dirty, for the first sync.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { acquireSimulator } from "./sim-pool.mjs";
import { checker, launchNative, buildApp, wait, until } from "./native-harness.mjs";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const args = process.argv.slice(2);
const flag = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
const simctl = (...a) => execFileSync("xcrun", ["simctl", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const from = git("rev-parse", flag("from", "fb61c509^"));
const sim = await acquireSimulator(flag("simulator"));
const { udid } = sim;
const PDF_BYTES = 9 * 1024 * 1024 + 123; // three 4 MB chunks
const { check, done } = checker();

// ---------------------------------------------------------------------------------------------
// The old build, from its commit, in a worktree of its own (kept between runs).

function buildOld() {
  const cacheRoot = path.join(os.homedir(), ".padsync/upgrade-cache");
  mkdirSync(cacheRoot, { recursive: true });
  const tree = path.join(cacheRoot, from.slice(0, 10));
  const derived = `${tree}-dd`;
  const app = path.join(derived, "Build/Products/Debug-iphonesimulator/padSync.app");
  // macOS empties the temporary folder file by file, so a build that has its folder can lack its
  // program. Then nothing in the old tree or its build can be trusted: both start again.
  if (["padSync", "_CodeSignature/CodeResources"].every((f) => existsSync(path.join(app, f)))) return app;
  rmSync(tree, { recursive: true, force: true });
  rmSync(derived, { recursive: true, force: true });
  git("worktree", "add", "--force", "--detach", tree, from);
  const local = path.join(repo, "ios/Config/Local.xcconfig");
  if (existsSync(local)) cpSync(local, path.join(tree, "ios/Config/Local.xcconfig"));
  execFileSync("xcodegen", { cwd: path.join(tree, "ios"), stdio: "ignore" });
  const log = `${derived}.log`;
  try {
    execFileSync("sh", ["-c", `exec "${repo}/scripts/apple-build.sh" build -project PadSync.xcodeproj -scheme PadSync -configuration Debug -destination "platform=iOS Simulator,id=${udid}" CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= ONLY_ACTIVE_ARCH=YES ARCHS=arm64 COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf -derivedDataPath "${derived}" > "${log}" 2>&1`], { cwd: path.join(tree, "ios"), stdio: "ignore" });
  } catch {
    throw new Error(`the old build failed; see ${log}`);
  }
  return app;
}

// ---------------------------------------------------------------------------------------------
// The seed page: the web app's db.ts bundled with the seed, served on a fixed origin (the
// storage is the origin's, so both builds must use the same one).

async function seedServer() {
  const { build } = await import("vite");
  const out = await build({ configFile: false, logLevel: "silent", root: repo,
    build: { write: false, minify: false, lib: { entry: path.join(repo, "scripts/two-device/upgrade-seed.ts"), formats: ["iife"], name: "UpgradeSeed" } } });
  const code = (Array.isArray(out) ? out[0] : out).output[0].code;
  let resolveSeeded;
  const seeded = new Promise((r) => { resolveSeeded = r; });
  let plan = null;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/upgrade-seeded") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { resolveSeeded(JSON.parse(body)); res.end("{}"); });
      return;
    }
    if (req.url?.startsWith("/upgrade-seed")) {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><meta name=viewport content="width=device-width"><title>seed</title><p id=s>seeding…</p>
<script>${code.replace(/<\/script/g, "<\\/script")}</script>
<script>
padsyncSeed(${JSON.stringify(plan)}).then(r => r, e => ({ ok: false, error: String(e && e.stack || e) }))
  .then(r => { document.getElementById("s").textContent = JSON.stringify(r); return fetch("/upgrade-seeded", { method: "POST", body: JSON.stringify(r) }); });
</script>`);
      return;
    }
    // Anything else an old build's screens ask for: nothing (no Worker, offline).
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { port: server.address().port, seeded, setPlan: (p) => { plan = p; }, close: () => server.close() };
}

// ---------------------------------------------------------------------------------------------
// Reading the native store from outside (the app terminated, so the file is quiet).

function store(bundle) {
  const container = simctl("get_app_container", udid, bundle, "data").trim();
  const file = path.join(container, "Library/Application Support/padsync.sqlite");
  const copy = mkdtempSync(path.join(os.tmpdir(), "upgrade-store-"));
  for (const ext of ["", "-wal", "-shm"]) if (existsSync(file + ext)) cpSync(file + ext, path.join(copy, `padsync.sqlite${ext}`));
  const q = (sql) => {
    const out = execFileSync("sqlite3", ["-json", path.join(copy, "padsync.sqlite"), sql], { encoding: "utf8" }).trim();
    return out ? JSON.parse(out) : [];
  };
  return { q, container, done: () => rmSync(copy, { recursive: true, force: true }) };
}

const meta = (s, key) => {
  const r = s.q(`SELECT value FROM meta WHERE key = '${key}'`)[0];
  return r ? JSON.parse(r.value) : undefined;
};

// ---------------------------------------------------------------------------------------------

let seed;
try {
  seed = await seedServer();
  const base = `http://127.0.0.1:${seed.port}`;
  console.log(`Upgrading from ${from.slice(0, 10)} (${git("log", "-1", "--format=%s", from).slice(0, 70)})`);
  const oldApp = buildOld();
  const newApp = process.env.APP ?? buildApp(udid);

  // 1. The old build, fresh, with a native notebook of its own.
  const old = await launchNative({ udid, app: oldApp, base, session: "", fresh: true });
  const made = await old.action("createNotebook", { title: "native newer", sections: 1 });
  const nativeNewerId = made.id;
  seed.setPlan({ nativeNewerId, pdfBytes: PDF_BYTES });
  // 2. Its web screen writes the web's own database.
  await old.action("openWeb", { path: "/upgrade-seed" });
  const result = await Promise.race([seed.seeded, wait(60_000).then(() => ({ ok: false, error: "the seed page never reported" }))]);
  check(result.ok === true, "the old build's web screen seeded its storage", result.error ?? `Dexie v${result.version}`);
  if (!result.ok) throw new Error("no seed");
  await wait(250); // IndexedDB's own flush
  old.terminate();
  await wait(250);
  const bundle = old.bundle;
  const before = store(bundle);
  const nativeBefore = before.q(`SELECT hlc FROM entity WHERE id = '${nativeNewerId}'`)[0]?.hlc;
  check(!!nativeBefore, "the old build's native notebook is in its store");
  check(before.q("SELECT id FROM entity WHERE id LIKE 'up-%'").length === 0, "the old build hasn't imported the seed (it was written after its own launch)");
  before.done();

  // 3. The new build over it, in place; killed at several points of its first launches.
  simctl("install", udid, newApp);
  for (const ms of [150, 400, 800, 1500, 2500]) {
    execFileSync("xcrun", ["simctl", "launch", "--terminate-running-process", udid, bundle], {
      env: { ...process.env, SIMCTL_CHILD_PADSYNC_TEST_BASE_URL: base }, stdio: "ignore" });
    await wait(ms);
    try { simctl("terminate", udid, bundle); } catch { /* already gone */ }
    await wait(300);
  }
  // 4. And a launch left to finish.
  const fresh = await launchNative({ udid, app: newApp, base, session: "", fresh: false });
  const finished = await until(async () => {
    const st = await fresh.state();
    const ms = st.migrationStatus;
    if (ms) {
      return !ms.inProgress && !!ms.receipt?.sourceStamp;
    }
    // Fallback if a build lacks migrationStatus.
    fresh.terminate(); await wait(300);
    const s = store(bundle);
    const r = meta(s, "legacyMigration");
    s.done();
    if (r?.sourceStamp) return true;
    await fresh.relaunch();
    await wait(3000);
    return false;
  }, 120_000, 50);
  fresh.terminate();
  await wait(200);
  check(finished, "the migration finished, with its receipt");
  const s = store(bundle);
  const ent = (id) => s.q(`SELECT id, hlc, deleted, dirty, data FROM entity WHERE id = '${id}'`)[0];

  const webOnly = ent("up-web-only");
  check(webOnly?.hlc === "1766000000000-0001-web.aaaa" && webOnly?.dirty === 1, "a web-only notebook arrives with its stamp, waiting to sync", JSON.stringify(webOnly));
  check(ent("up-stroke")?.hlc === "1766000000000-0004-web.aaaa", "its ink arrives with its stamp");
  check(ent("up-tombstone")?.deleted === 1 && ent("up-tombstone")?.dirty === 1, "a delete made in the web screen stays a delete, waiting to sync");
  check(!ent("up-synced"), "a row the server already has (clean) isn't copied");
  check(!ent("up-bad-stamp"), "a row with an invalid stamp isn't taken");
  const native = ent(nativeNewerId);
  check(native?.hlc === nativeBefore && !String(native?.data).includes("older web copy"), "the native store's newer copy wins over the web's older one");
  check(!ent("up-guest"), "nothing from the guest database reaches the account's store");
  const events = s.q("SELECT id, synced FROM event WHERE id LIKE 'up-ev-%'");
  check(events.length === 1 && events[0].id === "up-ev-unsent" && events[0].synced === 0, "the unsent event arrives once; the sent one doesn't", JSON.stringify(events));
  const asks = s.q("SELECT key FROM meta WHERE key LIKE 'ask-outbox:up-ask-%' ORDER BY key").map((r) => r.key);
  check(JSON.stringify(asks) === JSON.stringify(["ask-outbox:up-ask-1", "ask-outbox:up-ask-2"]), "queued questions keep their request ids", asks.join(", "));
  check(meta(s, "legacy:collectors")?.["padsync.conceptCards.job.up-job"]?.id === "up-job", "the concept-card job the web was waiting on is collected");
  const revs = s.q("SELECT hlc FROM revision WHERE entityId = 'up-stroke' ORDER BY hlc").map((r) => r.hlc);
  check(revs.length === 2, "the page history kept on the device arrives", revs.join(", "));
  check(!s.q("SELECT key FROM meta WHERE key = 'cursor'").length || meta(s, "cursor") !== 4242, "the web's sync cursor isn't copied");
  const pdf = path.join(s.container, "Library/Application Support/pdfs/local-upgrade.pdf");
  const bytes = existsSync(pdf) ? readFileSync(pdf) : null;
  check(bytes?.length === PDF_BYTES && createHash("sha256").update(bytes).digest("hex") === result.sha256, "the Local only PDF arrives byte for byte", bytes ? `${bytes.length} bytes` : "missing");
  const staging = existsSync(path.dirname(pdf)) ? execFileSync("ls", ["-a", path.dirname(pdf)], { encoding: "utf8" }).split("\n").filter((f) => f.startsWith(".staging")) : [];
  check(staging.length === 0, "no half-copied PDF is left behind", staging.join(", "));
  const receipt = meta(s, "legacyMigration");
  check(receipt?.version >= 2 && receipt?.found === true, "the receipt records the run", JSON.stringify(receipt));
  const maxImported = s.q("SELECT max(hlc) AS m FROM entity WHERE id LIKE 'up-%'")[0].m;
  s.done();

  // 5. The next local write stamps past everything imported.
  await fresh.relaunch();
  const after = await fresh.action("createNotebook", { title: "after upgrade", sections: 1 });
  fresh.terminate(); await wait(500);
  const s2 = store(bundle);
  const newHlc = s2.q(`SELECT hlc FROM entity WHERE id = '${after.id}'`)[0]?.hlc;
  check(!!newHlc && newHlc > maxImported, "a write after the upgrade stamps past the imported rows", `${newHlc} > ${maxImported}`);
  // 6. Another launch: nothing is taken twice, and the reader doesn't run (the storage is unchanged).
  const counts = (st) => JSON.stringify(st.q("SELECT (SELECT count(*) FROM entity) e, (SELECT count(*) FROM event) v, (SELECT count(*) FROM revision) r, (SELECT count(*) FROM meta WHERE key LIKE 'ask-outbox:%') a")[0]);
  const c1 = counts(s2);
  const at1 = meta(s2, "legacyMigration")?.at;
  s2.done();
  await fresh.relaunch();
  const settled2 = await until(async () => {
    const ms = (await fresh.state()).migrationStatus;
    return ms && ms.completed && !ms.inProgress ? ms : null;
  }, 30_000, 50);
  if (!settled2) await wait(4000);
  fresh.terminate(); await wait(200);
  const s3 = store(bundle);
  check(counts(s3) === c1, "a second launch takes nothing twice", c1);
  if (settled2) check(settled2.value.readerInvoked === false, "a second launch did not invoke the WebKit reader");
  check(meta(s3, "legacyMigration")?.at === at1, "a second launch doesn't read the web storage again");
  s3.done();
} finally {
  sim.release();
  seed?.close();
  done();
}
