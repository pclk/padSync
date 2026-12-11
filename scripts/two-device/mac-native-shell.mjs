// End-to-end verification of the Hybrid Native Mac Shell (-nativeShell) and the
// padsyncMacNative PDFKit/Quartz bridge against a private local Worker.
//
// Usage:
//   npm run build && node scripts/two-device/mac-native-shell.mjs
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionToken, until, wait } from "./devices.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const WORKER_PORT = Number(process.env.NATIVE_MAC_WORKER_PORT ?? 8793);
const CONTROL_PORT = Number(process.env.NATIVE_MAC_CONTROL_PORT ?? 47819);
const BASE = `http://localhost:${WORKER_PORT}`;
const stateDir = mkdtempSync(path.join(os.tmpdir(), "padsync-mac-native-state-"));
const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
};

async function waitForWorker(timeoutMs = 45_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(500) });
      if (r.ok) return;
    } catch {}
    await wait(250);
  }
  throw new Error(`Private Worker at ${BASE} did not become healthy within ${timeoutMs}ms:\n${serverErr}`);
}

async function ctl(method, route, body) {
  const res = await fetch(`http://127.0.0.1:${CONTROL_PORT}${route}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${route}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}
const state = () => ctl("GET", "/state");
const act = (type, extra = {}) => ctl("POST", "/action", { type, ...extra });
const inApp = async (js) => (await act("eval", { js })).value;

function appBinary() {
  const app = process.env.MAC_APP ?? path.join(root, "mac/build/Build/Products/Debug/padSync.app");
  if (!existsSync(app)) {
    execFileSync("xcodegen", [], { cwd: path.join(root, "mac"), stdio: "ignore" });
    execFileSync("xcodebuild", ["-project", "PadSyncMac.xcodeproj", "-scheme", "PadSyncMac", "-configuration", "Debug", "-derivedDataPath", "build", "-destination", "platform=macOS", "build"], { cwd: path.join(root, "mac"), stdio: "ignore" });
  }
  return path.join(app, "Contents/MacOS/padSync");
}

let serverErr = "";
const server = spawn(process.execPath, ["scripts/two-device/serve.mjs"], {
  cwd: root,
  env: { ...process.env, PORT: String(WORKER_PORT), PADSYNC_STATE_DIR: stateDir },
  stdio: ["ignore", "ignore", "pipe"],
});
server.stderr.on("data", (d) => { serverErr += d.toString(); });

let app;
try {
  await waitForWorker();
  const cookie = sessionToken();

  // Seed one notebook + one pending card into the Worker before launching the native Mac app.
  const now = Date.now();
  const hlc = (i) => `${String(now - 5_000 + i).padStart(13, "0")}-0000-seed`;
  const seedRes = await fetch(`${BASE}/api/sync`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `padsync_session=${cookie}` },
    body: JSON.stringify({
      since: 0,
      events: [],
      changes: [
        { id: "nb-native-1", kind: "notebook", notebookId: "nb-native-1", parentId: "", deleted: 0, hlc: hlc(1), data: { title: "Native Mac Test", createdAt: now } },
        { id: "sec-native-1", kind: "section", notebookId: "nb-native-1", parentId: "", deleted: 0, hlc: hlc(2), data: { order: 1, createdAt: now, template: "dots", minHeight: 1100, blocks: [] } },
        { id: "card-native-pending", kind: "card", notebookId: "nb-native-1", parentId: "sec-native-1", deleted: 0, hlc: hlc(3), data: { type: "basic", front: "Native Q", back: "Native A", status: "pending", createdAt: now } },
      ],
    }),
  });
  check(seedRes.ok, "seeded notebook and pending card into private Worker");

  const tLaunch = Date.now();
  app = spawn(appBinary(), ["-nativeShell", "-testControlPort", String(CONTROL_PORT), "-noBridgeMenu", "-ApplePersistenceIgnoreState", "YES"], {
    env: { ...process.env, PADSYNC_TEST_BASE_URL: BASE, PADSYNC_TEST_SESSION: cookie },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const healthy = await until(() => ctl("GET", "/health").then((h) => h.ok).catch(() => false), 20_000);
  const launchMs = Date.now() - tLaunch;
  check(!!healthy, "Hybrid Native Shell launches cleanly", `${launchMs} ms`);

  const s0 = await state();
  check(s0.shellMode === "native" && s0.webStarted === false, "starts in Native Shell with WebKit lazy/unloaded", JSON.stringify({ shellMode: s0.shellMode, webStarted: s0.webStarted }));

  // Native GRDB PadData sync pulls notebook & pending card and drives Dock badge without WebKit.
  const synced = await until(async () => {
    const s = await state();
    return s.nativeNotebooks >= 1 && s.nativePendingCards >= 1 && s.dockBadge === "1" ? s : false;
  }, 20_000);
  check(!!synced, "native GRDB MacStore syncs notebook, pending card and sets Dock badge without WebKit", synced ? `${synced.ms} ms, webStarted=${synced.value.webStarted}` : "timed out");
  check(synced && synced.value.webStarted === false, "WebKit remained unloaded throughout native sync & badge update");

  // Open Notebook (with native Chat panel), Settings, and Course Sources — WebKit must remain unloaded!
  await act("open", { path: "/notebook?id=nb-native-1" });
  await act("open", { path: "/settings" });
  await act("open", { path: "/sources" });
  const afterNativeNav = await state();
  check(afterNativeNav.shellMode === "native" && afterNativeNav.webStarted === false, "Notebook + Native Chat, Settings, and Course Sources open with zero WebKit boot", JSON.stringify({ shellMode: afterNativeNav.shellMode, webStarted: afterNativeNav.webStarted }));

  // Switch to Web Mode and verify live padsyncMacNative PDFKit + Quartz bridge over WKScriptMessageHandlerWithReply.
  const webMode = await act("shell", { mode: "web" });
  check(webMode.shellMode === "web", "switches cleanly to Web Mode");
  const bridgeReady = await until(() => inApp(`return location.origin === ${JSON.stringify(BASE)} && !!window.webkit?.messageHandlers?.padsyncMacNative`).catch(() => false), 30_000);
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

  const backNative = await act("shell", { mode: "native" });
  check(backNative.shellMode === "native", "switches cleanly back to Native Shell");
} finally {
  app?.kill("SIGTERM");
  server.kill("SIGTERM");
  rmSync(stateDir, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("\nAll Hybrid Native Mac Shell & NativeBridge E2E checks passed!");
