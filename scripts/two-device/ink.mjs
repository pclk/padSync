// Strokes between devices: the iPad draws a stroke and erases it; the Mac must show it as a real
// stroke (not a floating live copy) soon after it's drawn, and lose it soon after it's erased.
// Run against the local Worker (README.md): node scripts/two-device/ink.mjs
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASE, devices, importFile, setSyncConfig, until, wait } from "./devices.mjs";

const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
};
const work = mkdtempSync(path.join(os.tmpdir(), "padsync-ink-"));
const file = path.join(work, "ink.html");
writeFileSync(file, `<!doctype html><html><head><title>Ink check</title><meta name="padsync-doc" content="check/ink"><meta name="padsync-width" content="0.3"></head><body><section data-concept="I1" data-title="Ink"><h2>Ink</h2><p>Write beside this.</p></section></body></html>`);

// Fast preset by default: live ink at 30 fps, saved at once, erasing at once. Put back afterwards.
const restoreSync = await setSyncConfig({ liveInkMs: Number(process.env.LIVE_INK_MS ?? 33), debounceMs: 50, editSyncMs: 0, followMs: 33 });
let mac, ipad, close = async () => {};
let notebook = "";
/** This notebook's strokes on a page, read by its [notebookId+kind] index; the handle is closed each time. */
const strokes = (page) => page.evaluate((nb) => new Promise((ok, fail) => {
  const r = indexedDB.open("padsync");
  r.onerror = () => fail(r.error);
  r.onsuccess = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains("entities")) { db.close(); return ok([]); }
    const q = db.transaction("entities", "readonly").objectStore("entities").index("[notebookId+kind]").getAll([nb, "stroke"]);
    q.onsuccess = () => { db.close(); ok(q.result.map((e) => ({ id: e.id, deleted: !!e.deleted }))); };
    q.onerror = () => { db.close(); fail(q.error); };
  };
}), notebook);
const live = (page) => page.evaluate(() => window.padsyncProbes?.().Editor?.liveCopies ?? "?");
/** Picks a tool by its shortcut and makes sure it took: the key reached the page, not a text box. */
async function pickTool(page, key, kind) {
  await page.keyboard.press(key);
  const ok = await until(() => page.evaluate((k) => {
    try { return JSON.parse(localStorage.getItem("padsync.tool") ?? "{}").kind === k && !document.activeElement?.closest("input, textarea, [contenteditable]"); } catch { return false; }
  }, kind), 2_000);
  if (!ok) throw new Error(`the ${kind} isn't selected after pressing "${key}" (focus: ${await page.evaluate(() => document.activeElement?.tagName)})`);
}
// A drag on the iPad page's pad (the right of the section), as the Pencil would.
async function drag(page, y, steps = 30) {
  const box = await page.locator("[data-section-id]").first().boundingBox();
  const x0 = box.x + box.width * 0.55, x1 = box.x + box.width * 0.85;
  await page.mouse.move(x0, box.y + y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x0 + ((x1 - x0) * i) / steps, box.y + y + Math.sin(i / 3) * 20);
    await wait(16);
  }
  await page.mouse.up();
}

try {
  ({ mac, ipad, close } = await devices());
  const id = await importFile(mac.page, file);
  notebook = id;
  await Promise.all([ipad.page.goto(`${BASE}/notebook?id=${id}`, { waitUntil: "load" }), mac.page.goto(`${BASE}/notebook?id=${id}`, { waitUntil: "load" })]);
  await until(() => ipad.page.$("[data-section-id]"), 20_000);
  await until(() => mac.page.$("[data-section-id]"), 20_000);
  await wait(2500);

  // 1. Draw on the iPad: the Mac gets the saved stroke and drops its live copy.
  await pickTool(ipad.page, "p", "pen");
  const t0 = Date.now();
  await drag(ipad.page, 200);
  const saved = await until(async () => (await strokes(mac.page)).some((s) => !s.deleted), 10_000);
  check(!!saved, "the Mac has the iPad's stroke saved", saved ? `${Date.now() - t0} ms after the stroke began` : "not after 10 s");
  const copyGone = await until(async () => (await live(mac.page)) === "none", 10_000);
  check(!!copyGone, "the Mac's live copy gives way to the real stroke", copyGone ? `${Date.now() - t0} ms` : `still ${await live(mac.page)}`);
  await mac.page.screenshot({ path: path.join(work, "drawn.png") });

  // 2. Erase it on the iPad: the Mac loses it promptly, copy included.
  const target = (await strokes(ipad.page)).find((s) => !s.deleted)?.id;
  await pickTool(ipad.page, "e", "eraser");
  const t1 = Date.now();
  await drag(ipad.page, 200, 40);
  const erasedHere = await until(async () => (await strokes(ipad.page)).every((s) => s.deleted), 5_000);
  check((await strokes(ipad.page)).length === 1, "erasing drew nothing new", JSON.stringify(await strokes(ipad.page)));
  const gone = await until(async () => (await strokes(mac.page)).find((s) => s.id === target)?.deleted, 10_000);
  check(!!gone, "the Mac has that very stroke deleted", target);
  check(!!erasedHere, "the iPad erased its stroke", erasedHere ? `${Date.now() - t1} ms` : JSON.stringify(await strokes(ipad.page)));
  const erasedThere = await until(async () => (await strokes(mac.page)).every((s) => s.deleted) && (await live(mac.page)) === "none", 10_000);
  check(!!erasedThere, "the Mac drops the erased stroke", erasedThere ? `${Date.now() - t1} ms` : `strokes ${JSON.stringify(await strokes(mac.page))}, copies ${await live(mac.page)}`);

  // 3. Draw and erase quickly, before the Mac has painted it: no copy may be left floating. A race,
  // so a few times over.
  let floating = 0;
  for (let i = 0; i < 5; i++) {
    const y = 300 + i * 30;
    await pickTool(ipad.page, "p", "pen");
    await drag(ipad.page, y, 20);
    await pickTool(ipad.page, "e", "eraser");
    await drag(ipad.page, y, 30);
    const clean = await until(async () => (await live(mac.page)) === "none", 3_000);
    if (!clean) floating++;
  }
  check(!floating, "a stroke erased straight after drawing leaves nothing floating on the Mac", floating ? `${floating} of 5 left a copy` : "5 of 5 clean");
  await mac.page.screenshot({ path: path.join(work, "erased.png") });

  // 4. Erasing reaches the Mac while the eraser is still down, not once it lifts.
  await pickTool(ipad.page, "p", "pen");
  await drag(ipad.page, 440);
  const last = await until(async () => (await strokes(mac.page)).find((s) => !s.deleted)?.id, 10_000);
  await pickTool(ipad.page, "e", "eraser");
  const box = await ipad.page.locator("[data-section-id]").first().boundingBox();
  await ipad.page.mouse.move(box.x + box.width * 0.5, box.y + 440);
  await ipad.page.mouse.down();
  for (let i = 1; i <= 30; i++) {
    await ipad.page.mouse.move(box.x + box.width * (0.5 + (0.4 * i) / 30), box.y + 440 + Math.sin(i / 3) * 20);
    await wait(16);
  }
  const whileDown = await until(async () => (await strokes(mac.page)).find((s) => s.id === last?.value)?.deleted, 1_000);
  await ipad.page.mouse.up();
  check(!!whileDown, "the Mac drops an erased stroke while the eraser is still down", whileDown ? `${whileDown.ms} ms` : "not within 1 s");
} finally {
  await close();
  await restoreSync();
}
console.log(`\nScreenshots: ${work}`);
if (failures.length) {
  console.log(`${failures.length} failed`);
  process.exit(1);
}
