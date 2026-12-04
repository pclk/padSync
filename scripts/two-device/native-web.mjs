// The native app's sync against the web app's (PS-014): the iOS unit test NativeWebSyncTests draws a
// real PencilKit stroke into its own SQLite store and syncs it to the local Worker; a signed-in Mac
// browser must get the same entity, then its erase. macOS with Xcode and an iPad simulator; run
// against the local Worker (README.md):
//   node scripts/two-device/native-web.mjs        (npm run check:native-web)
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASE, importFile, mac, rows, sessionToken, until } from "./devices.mjs";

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

/** An available iPad simulator: SIMULATOR_ID, else the first one on the newest iOS. */
function simulator() {
  if (process.env.SIMULATOR_ID) return process.env.SIMULATOR_ID;
  const { devices } = JSON.parse(execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8" }));
  for (const runtime of Object.keys(devices).filter((r) => r.includes("iOS")).sort().reverse()) {
    const ipad = devices[runtime].find((d) => d.name.startsWith("iPad"));
    if (ipad) return ipad.udid;
  }
  throw new Error("No iPad simulator: install one in Xcode, or set SIMULATOR_ID.");
}

const file = path.join(work, "native.html");
writeFileSync(file, `<!doctype html><html><head><title>Native check</title><meta name="padsync-doc" content="check/native"></head><body><section data-concept="N1" data-title="Native"><h2>Native</h2><p>The iPad writes beside this.</p></section></body></html>`);

const browser = await mac();
let xcode = null;
try {
  const notebook = await importFile(browser.page, file);
  await browser.page.goto(`${BASE}/notebook?id=${notebook}`, { waitUntil: "load" });
  const section = await until(async () => (await rows(browser.page, notebook, "section"))[0]?.id, 20_000);
  if (!section) throw new Error("the Mac never had the notebook's section");

  if (!existsSync(path.join(ios, "PadSync.xcodeproj"))) execFileSync("xcodegen", { cwd: ios, stdio: "inherit" });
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
  xcode = spawn("sh", ["-c", `xcodebuild test -project PadSync.xcodeproj -scheme PadSync -destination "platform=iOS Simulator,id=${simulator()}" CODE_SIGNING_ALLOWED=NO -only-testing:PadSyncTests/NativeWebSyncTests > "${log}" 2>&1`], { cwd: ios, env, stdio: "ignore" });
  const finished = new Promise((done) => xcode.on("exit", (code) => done(code)));

  // 1. The stroke: the same entity on the Mac, live.
  const strokeFile = path.join(coord, "stroke-id");
  const built = await until(() => existsSync(strokeFile) || xcode.exitCode !== null, 15 * 60_000);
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
  check(code === 0, "the native test passed", `xcodebuild exit ${code}`);
} finally {
  if (xcode && xcode.exitCode === null) xcode.kill("SIGTERM");
  await browser.close();
}
if (failures.length) {
  console.log(`${failures.length} failed`);
  process.exit(1);
}
