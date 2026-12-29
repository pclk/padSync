// The Mac app makes canonical layout artifacts (native app plan §6.2, step 4.3) and the
// native iPad draws them: a padSync HTML page imported in the Mac's browser; the real Mac app
// (a Debug build from mac/, signed in to the same local Worker) lays it out with WebKit and uploads
// its vector PDF and geometry; the native iPad opening the notebook draws the Mac's artifact, not
// its own layout, and writes on it. The page's drop-downs open in the page on both, out of the fold sheet
// the Mac makes beside it, and what's written on one stays with it.
// Run with `npm run build` and `npm run build:ios-renderer` done:  node scripts/two-device/mac-artifacts.mjs
import { execFileSync, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checker, freePort, harness, until, wait } from "./native-harness.mjs";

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
    <div data-source="deck" data-unit="u4"><p>The slide says so.</p><details class="src"><summary>Slide · p. 4</summary><figure><img src="${picture}" alt="Slide 4" width="600" height="400"></figure></details></div>
    <div class="recall"><p>True or false? If ax = 0, either a = 0 or x = 0.</p>
      <details class="hint"><summary>Hint</summary><p>Consider the case where a is nonzero.</p></details>
      <details><summary>Answer</summary><p>Divide both sides by <span data-math>a</span>.</p></details></div>
    <div class="recall"><p>Next question</p><details><summary>Answer</summary><p>Different answer.</p></details></div></section></body></html>`);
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
  check(pass?.made === 2 && pass.failed === 0, "the app made the page's artifact and its fold sheet and sent them", JSON.stringify(pass));
  const rev = pass?.revisions?.[0];
  const geometry = rev ? await (await api(`/api/artifacts/${rev}`)).json() : null;
  check(geometry?.producer?.startsWith("webkit-mac:"), "the Worker has the Mac's layout", geometry?.producer);
  check(geometry?.actions?.some((a) => a.kind === "fold" && a.data?.body?.includes("tail goes to zero")), "with the fold and its hidden text", JSON.stringify(geometry?.actions?.map((a) => a.kind)));
  check(geometry?.text?.length > 3, "and the page's text by line", String(geometry?.text?.length));
  const folds = geometry?.actions?.filter((a) => a.kind === "fold") ?? [];
  check(folds.length === 6 && folds[1].w === 0 && folds[2].w > 0, "a drop-down inside a closed one has no place on the page", JSON.stringify(folds.map((a) => [a.data?.text, a.w])));
  const sheet = pass?.revisions?.[1] ? await (await api(`/api/artifacts/${pass.revisions[1]}`)).json() : null;
  const held = sheet?.actions?.filter((a) => a.kind === "fold").map((a) => a.data?.fold) ?? [];
  check(held.length === 6 && held.every((f) => f?.h > 20) && held[1].up === 0 && held[2].h > 400, "the sheet has every line open, the proof inside its answer", JSON.stringify(held));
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
  const near = (a, b, by = 1.5) => Math.abs(a - b) <= by;
  const tapped = await tap(folds[0]);
  check(tapped?.performed && tapped.open && tapped.title === "Why it converges" && near(tapped.height, held[0].h - held[1].h), "a finger on the line opens it in the page on the iPad", JSON.stringify(tapped));
  const now = await h.ipad.action("printed", { sectionId });
  const slide = now.lines?.find((l) => l.title.startsWith("Slide"));
  check(now.lines?.length === 6 && near(slide.y, folds[2].y + tapped.height), "the page goes on below it, with the line inside it in place", JSON.stringify(now.lines));
  const opened = await tap(slide);
  check(opened?.open && near(opened.height, held[2].h), "and the slide behind the next one opens under it", JSON.stringify(opened));
  if (process.env.SHOTS) { await wait(1500); execFileSync("xcrun", ["simctl", "io", h.udid, "screenshot", path.join(process.env.SHOTS, "lines-ipad.png")], { stdio: "ignore" }); }

  // The Mac's browser shows the same lines open, in its own layout.
  await h.ipad.action("syncNow");
  await page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const at = `[data-section-id="${sectionId}"]`;
  const lines = () => page.evaluate((q) => [...document.querySelectorAll(`${q} details`)].map((d) => d.open), at);
  const same = await until(async () => { const l = await lines(); return l[0] && !l[1] && l[2]; }, 30_000);
  check(!!same, "the lines opened on the iPad are open in the Mac's browser", JSON.stringify(await lines()));
  const summary = page.locator(`${at} .section-content summary`, { hasText: "Slide" });
  const press = async (target) => { await target.evaluate((e) => e.scrollIntoView({ block: "center" })); const b = await target.boundingBox(); await page.mouse.click(b.x + 20, b.y + b.height / 2); };
  await press(summary);
  check(!!(await until(async () => !(await lines())[2], 5_000)), "a click there closes one");
  check((await page.locator(`${at} [data-fold-marks] [data-line]`).count()) === 6, "and its line runs on in dots");
  const liveHint = page.locator(`${at} .section-content summary`, { hasText: "Hint" });
  await press(liveHint);
  // The extra writing space makes the browser adopt the Mac's layout. The old
  // HTML remains mounted but hidden, so follow the visible control through the switch.
  const hintChip = page.locator(`${at} [data-artifact-action="fold"][aria-label="Hint"]`);
  await hintChip.waitFor({ state: "visible" });
  check(!!(await until(async () => (await hintChip.getAttribute("aria-expanded")) === "true", 10_000)),
    "the live hint opens inline and stays open when the browser adopts the Mac's layout");
  await hintChip.click();
  check(!!(await until(async () => (await hintChip.getAttribute("aria-expanded")) === "false", 5_000)), "a second click closes it in the page");
  await h.ipad.action("syncNow");
  check(!!(await until(async () => { const l = (await h.ipad.action("printed", { sectionId })).lines; return l && !l.find((x) => x.title.startsWith("Slide")).open; }, 15_000)), "on the iPad too");

  // Ink on what a line opened stays with the line.
  await h.ipad.action("drawStroke", { sectionId, points: Array.from({ length: 16 }, (_, i) => [900 + i * 10, tapped.top + 40 + Math.sin(i) * 4]) });
  await h.ipad.action("syncNow");
  const chips = page.locator(`${at} [data-artifact-action="fold"]`);
  const drawn = await until(async () => (await chips.count()) === 6 && (await page.locator(`${at} [data-slice="sheet"] img`).count()) > 0, 30_000);
  check(!!drawn, "with ink on it, the browser draws the Mac's artifact with the line open in it", String(await chips.count()));
  const kept = (await h.ipad.rows(notebook)).filter((r) => r.kind === "stroke" && !r.deleted).map((r) => r.parentId);
  check(kept.length === 1 && kept[0].startsWith(`fold-${sectionId}-`), "the ink is kept with the line", JSON.stringify(kept));
  await chips.nth(0).click();
  const folded = await until(async () => (await page.locator(`${at} [data-written]`).count()) === 1 && (await page.locator(`${at} [data-slice="sheet"]`).count()) === 0, 10_000);
  check(!!folded, "closed, the line shows there's writing behind it");
  await h.ipad.action("syncNow");
  const back = await until(async () => { const l = (await h.ipad.action("printed", { sectionId })).lines?.[0]; return l && !l.open && l.hides ? l : null; }, 15_000);
  check(!!back, "and so does the iPad's");
  // Spacing the next block from the browser, then growing that same gap on Pencil lift.
  const grip = page.locator(`${at} [data-spacing]`).first();
  await grip.scrollIntoViewIfNeeded();
  const handle = await grip.boundingBox(), unit = handle.width / 44;
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 84 * unit, { steps: 6 });
  await page.mouse.up();
  const spaced = async (height) => (await until(async () => {
    const p = await h.ipad.action("printed", { sectionId });
    return p.spacing?.[0]?.space === height ? p : null;
  }, 15_000))?.value;
  const first = await spaced(84);
  check(!!first && near(first.lines[0].y, folds[0].y + 84), "dragging the browser handle moves the next block on the iPad");
  const edge = first.spacing[0].y, strokeY = edge - 12;
  const working = await h.ipad.action("drawStroke", { sectionId, pencil: true, points: [[904, strokeY], [934, strokeY], [960, strokeY]] });
  const taller = await spaced(168);
  check(working.saved && taller?.ink.some(([, v]) => near(v, strokeY)), "Pencil lift adds three lines and keeps the new writing where it was");
  await h.ipad.action("syncNow");
  const moved = await until(async () => near(await chips.first().evaluate((el) => parseFloat(el.style.top)), folds[0].y + 168), 15_000);
  check(!!moved, "the browser shows the same extra paper after sync");
  await grip.dblclick();
  const fit = await spaced(112);
  check(!!fit && near(fit.spacing[0].y, edge + 28), "double-click fits to the bottom of the handwriting");
  await h.ipad.action("closeNotebook");
  await h.ipad.action("openNotebook", { id: notebook });
  const reopened = await until(async () => {
    const p = await h.ipad.action("printed", { sectionId });
    return p.spacing?.[0]?.space === 112 && p.ink.some(([, v]) => near(v, strokeY));
  }, 15_000);
  check(!!reopened, "the gap and its handwriting survive reopening");
  // The live hint already made room. Reuse it, then open both replies and write on the extra paper.
  const read = () => h.ipad.action("printed", { sectionId });
  const line = (p, n) => p.lines.find(l => l.n === n);
  const initial = await read(), hint = line(initial, 3), answer = line(initial, 4), next = line(initial, 5);
  await h.ipad.action("scrollToSection", { sectionId, offset: Math.max(0, hint.y - 200) });
  const stroke = y => h.ipad.action("drawStroke", { sectionId, points: [[930, y], [945, y], [960, y]] });
  const has = (p, y) => p.ink.some(([x, v]) => near(x, 945, 4) && near(v, y, 2));
  const work = [hint.y, answer.y + answer.h - 5];
  for (const y of [...work, next.y]) await stroke(y);
  const openedHint = await tap(hint), during = await read();
  check(openedHint.open && openedHint.height > 0 && near(line(during, 4).y, answer.y + openedHint.height) && work.every(y => has(during, y)),
    "Hint unfolds in the question without splitting the working beside it");
  const openedAnswer = await tap(line(during, 4)), both = await read();
  const divider = both.spacing.find(d => d.y > line(both, 4).y);
  const shift = line(both, 5).y - next.y;
  check(openedAnswer.open && shift > 0 && shift <= openedAnswer.height + 2 && has(both, next.y + shift) && work.every(y => has(both, y)),
    "Answer shares the question's paper and moves later work with the next question", JSON.stringify({ shift, openedAnswer }));
  const beside = hint.y + hint.h + 8, extra = divider.y - 12;
  const added = await stroke(beside);
  await stroke(extra);
  await tap(line(both, 3));
  await tap(line(await read(), 4));
  const after = await read(), stable = p => [...work, beside, extra, next.y + shift].every(y => has(p, y));
  check(!line(after, 3).open && !line(after, 4).open && stable(after) && near(line(after, 5).y, next.y + shift),
    "closing both keeps old and new ink on the same paper", JSON.stringify(after.ink));
  await h.ipad.action("syncNow");
  check((await h.ipad.rows(notebook)).some(r => r.id === added.id && r.parentId === sectionId), "writing beside the open hint belongs to the page");
  const answerChip = page.locator(`${at} [data-artifact-action="fold"][aria-label="Answer"]`).first();
  await until(async () => (await page.locator(`${at} [data-slice="sheet"]`).count()) === 0, 10_000);
  await answerChip.click();
  const expanded = await until(async () => {
    const p = await read();
    return line(p, 4).open && near(line(p, 5).y, next.y + shift) && stable(p);
  }, 15_000);
  check(!!expanded, "the browser reopens the answer inline on both devices without another shift");
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, "lines-mac.png") });
} catch (e) {
  check(false, "the scenario ran", e.stack ?? String(e));
} finally {
  app?.kill();
  await h.close();
  done();
}
