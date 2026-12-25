// The native app's sync against the web app's (PS-014): the iOS unit test NativeWebSyncTests draws a
// real PencilKit stroke into its own SQLite store and syncs it to the local Worker; a signed-in Mac
// browser must get the same entity, then its erase. macOS with Xcode and an iPad simulator; run
// against the local Worker (README.md):
//   node scripts/two-device/native-web.mjs        (npm run check:native-web)
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASE, importFile, mac, makeRoomName, rows, sessionToken, until } from "./devices.mjs";
import { api, pdf, upload } from "./pdf-fixture.mjs";
import { acquireSimulator } from "./sim-pool.mjs";

const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
};
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const ios = path.join(repo, "ios");
const work = mkdtempSync(path.join(os.tmpdir(), "padsync-native-web-"));
const coord = path.join(work, "coord");
execFileSync("mkdir", ["-p", coord]);

// Fixed source and prompt IDs in the shared fixture belong to this run alone.
process.env.PADSYNC_TEST_ROOM ??= makeRoomName("native-web");
async function seedParity(now) {
  const fixture = JSON.parse(readFileSync(path.join(repo, "tests/fixtures/device-parity.json"), "utf8"));
  writeFileSync(path.join(coord, "parity.json"), JSON.stringify(fixture));
  const row = (id, kind, data, notebookId = "course", parentId = "") =>
    ({ id, kind, data, notebookId, parentId, deleted: 0, hlc: `${now}-0001-mac` });
  const sources = Object.entries(fixture.sources).map(([id, data]) => row(id, "source", {
    name: id + ".pdf", path: "Week 1/" + id + ".pdf", origin: "folder", class: "readable",
    size: 600, modifiedAt: now, addedAt: now, seenAt: now, ...data,
  }));
  await api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, events: [], changes: [
    row("course", "folder", { name: "Test", createdAt: now, course: { code: "CS", concepts: [{ id: "C1", label: "Logic", week: 1 }] } }),
    ...sources,
    ...Object.entries(fixture.cards).map(([id, data]) => row(id, "card", data, id === "paused" ? "other" : "course")),
    ...Object.entries(fixture.states).map(([id, data]) => row(id, "cardstate", data, "other", "paused")),
  ] }) });
  await api("/api/prefs", { method: "PUT", body: JSON.stringify({ key: "device.ipad", value: {
    "padsync.prompts": { v: JSON.stringify(fixture.prompts), at: now },
    "padsync.cards.newPerDay": { v: JSON.stringify(fixture.newPerDay), at: now },
  } }) });
}

const file = path.join(work, "native.html");
writeFileSync(file, `<!doctype html><html><head><title>Native check</title><meta name="padsync-doc" content="check/native"></head><body><section data-concept="N1" data-title="Native"><h2>Native</h2><p>The iPad writes beside this.</p></section></body></html>`);

const sim = await acquireSimulator();
let browser;
let xcode = null;
try {
  browser = await mac();
  const notebook = await importFile(browser.page, file);
  await browser.page.goto(`${BASE}/notebook?id=${notebook}`, { waitUntil: "load" });
  const section = await until(async () => (await rows(browser.page, notebook, "section"))[0]?.id, 20_000);
  if (!section) throw new Error("the Mac never had the notebook's section");

  // No Mac bridge in this room. A course scan and its server PDF must suffice.
  const now = Date.now(), course = "course-" + notebook, name = "Slides.PDF";
  await seedParity(now);
  const bytes = pdf("Server original " + notebook.slice(-8));
  const doc = await upload(bytes, name, course, { source: true });
  const row = (id, kind, data) => ({ id, kind, notebookId: course, parentId: "", deleted: 0, hlc: `${now}-0001-mac`, data });
  await api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, events: [], changes: [
    row(course, "folder", { name: "Lectures", course: { code: "CS" }, createdAt: now }),
    row("source-" + notebook, "source", { name, path: "Week 2/" + name, state: "new", origin: "folder", class: "readable",
      size: bytes.length, fingerprint: doc.slice("source-".length), modifiedAt: now, addedAt: now, seenAt: now }),
  ] }) });

  execFileSync(process.execPath, [path.join(repo, "scripts/xcodegen-if-stale.mjs"), "ios"], { cwd: repo, stdio: "inherit" });
  const env = {
    ...process.env,
    TEST_RUNNER_PADSYNC_TEST_BASE_URL: BASE,
    TEST_RUNNER_PADSYNC_TEST_SESSION: sessionToken(),
    TEST_RUNNER_PADSYNC_NOTEBOOK_ID: notebook,
    TEST_RUNNER_PADSYNC_SECTION_ID: section.value,
    TEST_RUNNER_PADSYNC_COORD_DIR: coord,
  };
  const log = path.join(work, "xcodebuild.log");
  console.log(`xcodebuild log: ${log}`);
  const derived = path.join(ios, "build");
  if (process.env.PADSYNC_IOS_TESTS_BUILT !== "1") {
    const buildLog = path.join(work, "xcodebuild-build.log");
    console.log(`xcodebuild build log: ${buildLog}`);
    execFileSync("sh", ["-c", `exec "${repo}/scripts/apple-build.sh" build-for-testing -project PadSync.xcodeproj -scheme PadSync -derivedDataPath "${derived}" -destination "platform=iOS Simulator,id=${sim.udid}" ONLY_ACTIVE_ARCH=YES ARCHS=arm64 COMPILER_INDEX_STORE_ENABLE=NO CODE_SIGNING_ALLOWED=NO > "${buildLog}" 2>&1`], { cwd: ios, env, stdio: "ignore" });
  }
  xcode = spawn("sh", ["-c", `exec "${repo}/scripts/apple-build.sh" test-without-building -parallel-testing-enabled NO -project PadSync.xcodeproj -scheme PadSync -derivedDataPath "${derived}" -destination "platform=iOS Simulator,id=${sim.udid}" -only-testing:PadSyncTests/NativeWebSyncTests > "${log}" 2>&1`], { cwd: ios, env, stdio: "ignore" });
  const finished = new Promise((done) => xcode.on("exit", (code) => done(code)));

  // 1. The stroke: the same entity on the Mac, live.
  const strokeFile = path.join(coord, "stroke-id");
  const built = await until(() => existsSync(strokeFile) || xcode.exitCode !== null, 15 * 60_000, 25);
  const id = existsSync(strokeFile) ? readFileSync(strokeFile, "utf8").trim() : null;
  check(!!built && !!id, "the native test drew and synced a stroke", id ?? `xcodebuild exited ${xcode.exitCode}`);
  if (id) {
    const stroke = (await until(async () => (await rows(browser.page, notebook, "stroke")).find((r) => r.id === id && !r.deleted), 20_000))?.value;
    check(!!stroke, "the Mac has the native stroke under the same id", stroke ? `${stroke.data.pts.length / 6} points, ${stroke.data.color}` : "not after 20 s");
    check(!!stroke && stroke.parentId === section.value && stroke.data.pts.length >= 12 && /^#[0-9a-f]{6}$/i.test(stroke.data.color), "its points and colour decode as the web's");
    writeFileSync(path.join(coord, "seen"), "1");

    // 2. The erase: the same entity, now deleted.
    const erased = await until(async () => (await rows(browser.page, notebook, "stroke")).find((r) => r.id === id)?.deleted, 60_000);
    check(!!erased, "the Mac has the native erase on the same id", erased ? `${erased.ms} ms` : "still live after 60 s");
  }
  const code = await finished;
  if (code !== 0) console.error(readFileSync(log, "utf8").slice(-3500));
  check(code === 0, "native course originals, phone file selection, desktop job controls, settings and review counts", `xcodebuild exit ${code}`);
} finally {
  if (xcode && xcode.exitCode === null) xcode.kill("SIGTERM");
  sim.release();
  await browser?.close();
  rmSync(work, { recursive: true, force: true });
}
if (failures.length) {
  console.log(`${failures.length} failed`);
  process.exit(1);
}
