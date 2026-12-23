// The Mac app makes canonical layout artifacts (docs/native-app-plan.md §6.2, step 4.3) and the
// native iPad draws them: a padSync HTML page imported in the Mac's browser; the real Mac app
// (a Debug build from mac/, signed in to the same local Worker) lays it out with WebKit and uploads
// its vector PDF and geometry; the native iPad opening the notebook draws the Mac's artifact, not
// its own layout, and writes on it. What's behind the page's drop-downs opens in place on both.
// Run with `npm run build` and `npm run build:ios-renderer` done:  node scripts/two-device/mac-artifacts.mjs
import { execFileSync, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checker, freePort, harness, until } from "./native-harness.mjs";

const { check, done } = checker();
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const PORT = Number(process.env.CONTROL_PORT) || await freePort();
const h = await harness();
const api = (p, init = {}) => fetch(`${h.macBase}${p}`, { ...init, headers: { cookie: `padsync_session=${h.session}`, "content-type": "application/json", ...(init.headers ?? {}) } });
const ctl = async (route, body) => {
  const res = await fetch(`http://127.0.0.1:${PORT}${route}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
  return res.json();
};
const inApp = async (js) => (await ctl("/action", { type: "eval", js })).value;

function appPath() {
  if (process.env.MAC_APP) return process.env.MAC_APP;
  const app = path.join(root, "mac/build/Build/Products/Debug/padSync.app");
  if (!existsSync(app) || process.env.REBUILD_MAC) {
    execFileSync(process.execPath, [path.join(root, "scripts/xcodegen-if-stale.mjs"), "mac"], { cwd: root, stdio: "ignore" });
    execFileSync(path.join(root, "scripts/apple-build.sh"), ["-project", "PadSyncMac.xcodeproj", "-scheme", "PadSyncMac", "-configuration", "Debug", "-derivedDataPath", "build", "-destination", "platform=macOS", "ONLY_ACTIVE_ARCH=YES", "ARCHS=arm64", "COMPILER_INDEX_STORE_ENABLE=NO", "DEBUG_INFORMATION_FORMAT=dwarf", "build"], { cwd: path.join(root, "mac"), stdio: "ignore" });
  }
  return app;
}

const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";
let app;
try {
  const file = path.join(h.work, "lesson.html");
  writeFileSync(file, `<!doctype html><html><head><title>Series</title><meta name="padsync-doc" content="check/mac-artifacts-${Date.now()}"></head><body>
    <section data-concept="K1"><h2>Geometric series</h2><p>${"The terms shrink by a constant ratio, so the partial sums settle. ".repeat(12)}</p>
    <details><summary>Why it converges</summary><p>Because |r| &lt; 1 the tail goes to zero.</p><details><summary>The proof</summary><p>By limits.</p></details></details>
    <div data-source="deck" data-unit="u4"><p>The slide says so.</p><details class="src"><summary>Slide · p. 4</summary><figure><img src="${picture}" alt="Slide 4" width="600" height="400"></figure></details></div></section></body></html>`);
  const page = h.mac.page;
  await page.goto(`${h.macBase}/`, { waitUntil: "load" });
  const input = page.locator("input[type=file]"), button = page.getByRole("button", { name: /^Import$/ });
  await until(async () => (await input.count()) || (await button.count()), 30_000);
  if (!(await input.count())) await button.first().click();
  await page.setInputFiles("input[type=file]", file);
  await page.waitForURL(/\/notebook\?id=/, { timeout: 30_000 });
  const notebook = new URL(page.url()).searchParams.get("id");
  check(!!notebook, "the Mac's browser imported an HTML page", notebook);
  await until(async () => (await api(`/api/sync`, { method: "POST", body: JSON.stringify({ since: 0, changes: [], events: [] }) }).then((r) => r.json())).changes.some((c) => c.notebookId === notebook && c.kind === "section"), 30_000);

  app = spawn(path.join(appPath(), "Contents/MacOS/padSync"), ["-testControlPort", String(PORT), "-noBridgeMenu", "-ApplePersistenceIgnoreState", "YES"], {
    env: { ...process.env, PADSYNC_TEST_BASE_URL: h.macBase, PADSYNC_TEST_SESSION: h.session, PADSYNC_BRIDGE_CONFIG: path.join(h.work, "bridge.json") },
    stdio: ["ignore", "ignore", process.env.DEBUG ? "inherit" : "ignore"],
  });
  const up = await until(() => ctl("/health").then((x) => x.ok).catch(() => false), 30_000, 25);
  check(!!up, "the Mac app is up");
  await ctl("/action", { type: "open", path: `/notebook?id=${notebook}` });
  const can = await until(() => inApp(`return typeof window.padsyncProduceArtifacts === "function" && !!window.webkit?.messageHandlers?.padsyncMacArtifact`).catch(() => false), 40_000);
  check(!!can, "the app's page can make artifacts");
  const synced = await until(() => inApp(`return await new Promise((ok) => { const r = indexedDB.open("padsync"); r.onsuccess = () => { const q = r.result.transaction("entities").objectStore("entities").index("[notebookId+kind]").getAll([${JSON.stringify(notebook)}, "section"]); q.onsuccess = () => ok(q.result.length > 0); q.onerror = () => ok(false); }; r.onerror = () => ok(false); })`).catch(() => false), 40_000);
  check(!!synced, "the app has the notebook's sections");
  const pass = await inApp(`return await window.padsyncProduceArtifacts({ notebookIds: [${JSON.stringify(notebook)}] })`);
  check(pass?.made >= 1 && pass.failed === 0, "the app made the page's artifact and sent it", JSON.stringify(pass));
  const rev = pass?.revisions?.[0];
  const geometry = rev ? await (await api(`/api/artifacts/${rev}`)).json() : null;
  check(geometry?.producer?.startsWith("webkit-mac:"), "the Worker has the Mac's layout", geometry?.producer);
  check(geometry?.actions?.some((a) => a.kind === "fold" && a.data?.body?.includes("tail goes to zero")), "with the fold and its hidden text", JSON.stringify(geometry?.actions?.map((a) => a.kind)));
  check(geometry?.text?.length > 3, "and the page's text by line", String(geometry?.text?.length));
  const folds = geometry?.actions?.filter((a) => a.kind === "fold") ?? [];
  check(folds.length === 3 && folds[1].w === 0 && folds[2].w > 0, "a drop-down inside a closed one has no place on the page", JSON.stringify(folds.map((a) => [a.data?.text, a.w])));
  const again = await inApp(`return await window.padsyncProduceArtifacts({ notebookIds: [${JSON.stringify(notebook)}] })`);
  check(again.made === 0, "a second pass makes nothing again", JSON.stringify(again));

  // The native iPad: the same page draws the Mac's artifact, not its own layout.
  await h.ipad.action("syncNow");
  await until(async () => (await h.ipad.rows(notebook)).some((r) => r.kind === "section"), 30_000);
  await h.ipad.action("openNotebook", { id: notebook });
  const sectionId = (await h.ipad.rows(notebook)).find((r) => r.kind === "section" && !r.deleted)?.id;
  const printed = (await until(async () => { const p = await h.ipad.action("printed", { sectionId }); return p.artifact ? p : null; }, 30_000))?.value;
  check(printed?.revision === rev, "the iPad names the same layout revision as the Mac", `${printed?.revision} vs ${rev}`);
  check(printed?.artifact?.producer?.startsWith("webkit-mac:") && !printed.ownLayout, "the iPad draws the Mac's artifact", JSON.stringify(printed?.artifact));
  const tap = (a) => (a ? h.ipad.action("tapPage", { sectionId, x: a.x + a.w / 2, y: a.y + a.h / 2 }) : null);
  const tapped = await tap(folds[0]);
  check(tapped?.performed && tapped.shown === "Why it converges" && tapped.pictures === 0, "a finger on the fold opens it on the iPad", JSON.stringify(tapped));
  const slide = await tap(folds[2]);
  check(slide?.performed && slide.shown === "Slide · p. 4" && slide.pictures === 1, "and the slide behind the next one, inside its source's block, as a picture", JSON.stringify(slide));
  await h.ipad.action("dismissPresented");

  // The Mac's browser opens the same drop-down: over its own layout, then over the artifact it draws
  // once there's ink on the page.
  await page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const card = () => until(() => page.evaluate(() => { const c = document.querySelector("[data-fold-card]"), img = c?.querySelector("img"); return img?.naturalWidth ? { title: c.getAttribute("aria-label"), alt: img.alt } : null; }), 5_000);
  const summary = page.locator(`[data-section-id="${sectionId}"] .section-content summary`, { hasText: "Slide" });
  await summary.waitFor({ timeout: 30_000 });
  await summary.evaluate((e) => e.scrollIntoView({ block: "center" }));
  const box = await summary.boundingBox();
  await page.mouse.click(box.x + 20, box.y + box.height / 2);
  const live = await card();
  check(live?.value?.alt === "Slide 4", "the browser opens it with its picture", JSON.stringify(live?.value ?? null));
  await page.keyboard.press("Escape");
  check((await page.locator("[data-fold-card]").count()) === 0, "Escape closes it");
  await h.ipad.action("drawStroke", { sectionId, points: Array.from({ length: 16 }, (_, i) => [900 + i * 10, 400 + Math.sin(i) * 8]) });
  await h.ipad.action("syncNow");
  const chips = page.locator(`[data-section-id="${sectionId}"] [data-artifact-action="fold"]`);
  const drawn = await until(async () => (await chips.count()) === 2, 30_000);
  check(!!drawn, "with ink on it, the browser draws the Mac's artifact and its two drop-downs", String(await chips.count()));
  await chips.nth(1).click();
  const opened = await card();
  check(opened?.value?.alt === "Slide 4", "and opens the same one over that", JSON.stringify(opened?.value ?? null));
} catch (e) {
  check(false, "the scenario ran", e.stack ?? String(e));
} finally {
  app?.kill();
  await h.close();
  done();
}
