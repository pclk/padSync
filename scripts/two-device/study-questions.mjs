// "Your questions" on the Overview, live across devices (docs/course-generation-plan.md 2.2): a question added in
// the Mac's Study tab reaches the iPad through sync and fills the page's slot there, in the hint's
// own height, so the iPad's ink beside it doesn't move; ticking it off on the Mac shows it answered.
//   npm run build && npm run serve:devices, then: node scripts/two-device/study-questions.mjs
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASE, devices, importFile, until, wait } from "./devices.mjs";

const failures = [];
const check = (ok, what, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`); if (!ok) failures.push(what); };
const work = mkdtempSync(path.join(os.tmpdir(), "padsync-questions-"));
const file = path.join(work, "overview.html");
const run = Date.now();
const code = `QC${String(run).slice(-4)}`;
writeFileSync(file, `<!doctype html><html><head><title>${code} · Week 5 Overview</title><meta name="padsync-doc" content="${code.toLowerCase()}/w05/overview"></head><body>
<section data-concept="C5.1" data-title="C5.1 Equivalence relations"><h2>Equivalence relations</h2><p>Some relations behave like equality.</p>
<h3 data-frame>Your questions</h3>
<div class="your-questions-slot" style="display:flow-root" data-study-questions="C5.1" data-frame><p class="slot" data-frame>Ask them in the Survey dialogue, or write them on the pad.</p></div>
<p>After the slot: this line must not move.</p></section></body></html>`);

/** Puts rows into the page's own store, marked to sync, as the app's writes are. */
const put = (page, rows) => page.evaluate((rs) => new Promise((ok, fail) => {
  const r = indexedDB.open("padsync");
  r.onerror = () => fail(r.error);
  r.onsuccess = () => {
    const tx = r.result.transaction("entities", "readwrite");
    for (const row of rs) tx.objectStore("entities").put({ ...row, hlc: `${Date.now()}-0000-check`, dirty: 1 });
    tx.oncomplete = () => { r.result.close(); ok(); };
    tx.onerror = () => fail(tx.error);
  };
}), rows);
const get = (page, id) => page.evaluate((i) => new Promise((ok) => {
  const r = indexedDB.open("padsync");
  r.onsuccess = () => {
    const q = r.result.transaction("entities").objectStore("entities").get(i);
    q.onsuccess = () => { r.result.close(); ok(q.result); };
  };
}), id);
const slot = (page) => page.evaluate(() => {
  const el = document.querySelector("[data-study-questions]");
  const after = [...document.querySelectorAll(".html-page p")].find((p) => p.textContent?.includes("must not move"));
  return el && { summary: el.querySelector("summary")?.textContent ?? null, height: el.getBoundingClientRect().height, after: after?.getBoundingClientRect().top ?? null, items: [...el.querySelectorAll("li")].map((li) => li.textContent) };
});

const { mac, ipad, close } = await devices();
try {
  // The Mac imports the Overview and files it in a course (the course folder is set up by hand; the
  // question below goes through the app).
  const id = await importFile(mac.page, file);
  const folderId = `fold-${run}`;
  const nb = await get(mac.page, id);
  await put(mac.page, [
    { id: folderId, kind: "folder", notebookId: folderId, parentId: "", deleted: 0, data: { name: code, course: { code, concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5", week: 5 }], weeks: [{ n: 5 }] } } },
    { ...nb, data: { ...nb.data, folderId } },
  ]);
  await mac.page.reload({ waitUntil: "load" });
  await wait(3000);

  // The iPad opens it: the hint, at its height, before any question.
  await ipad.page.goto(`${BASE}/notebook?id=${id}`, { waitUntil: "load" });
  const before = await until(() => slot(ipad.page), 30_000);
  check(!!before && before.value.summary === null, "the iPad's Overview shows the slot's hint before any question", JSON.stringify(before?.value));

  // The Mac asks a question in the Study tab, on that section.
  await mac.page.goto(`${BASE}/notebook?id=${id}`, { waitUntil: "load" });
  await until(() => mac.page.locator("[data-section-slot]").count(), 20_000);
  const tab = mac.page.getByRole("tab", { name: /^study$/i });
  await until(() => tab.count(), 15_000);
  await tab.first().click();
  const input = mac.page.getByLabel("Add a question");
  await input.waitFor({ timeout: 15_000 });
  await input.fill("Why does an equivalence relation need all three properties?");
  await input.press("Enter");
  const local = await until(async () => (await slot(mac.page))?.summary, 15_000);
  check(!!local, "the Mac's own Overview fills the slot at once", local?.value);

  // Sync carries it to the iPad, whose page fills the slot without being made again.
  const there = await until(async () => {
    const s = await slot(ipad.page);
    return s?.summary?.startsWith("1 question you asked") ? s : null;
  }, 45_000);
  check(!!there, "the iPad's Overview shows the question asked on the Mac", there ? `${there.ms} ms: ${there.value.items.join(" | ")}` : JSON.stringify(await slot(ipad.page)));
  if (there && before) {
    check(Math.abs(there.value.height - before.value.height) < 1, "the slot keeps the hint's height, so nothing moves", `${before.value.height} → ${there.value.height}`);
    check(Math.abs((there.value.after ?? 0) - (before.value.after ?? 0)) < 1, "the line after the slot stays where it was", `${before.value.after} → ${there.value.after}`);
  }

  // Ticked off on the Mac: answered on the iPad.
  await mac.page.getByRole("button", { name: /^Done: Why does an equivalence/ }).first().click();
  const answered = await until(async () => ((await slot(ipad.page))?.summary ?? "").includes("all answered"), 45_000);
  check(!!answered, "ticked off on the Mac, the iPad shows it answered", (await slot(ipad.page))?.summary ?? "");
} catch (e) {
  check(false, "the run finished", e.stack ?? String(e));
} finally {
  await close();
}
if (failures.length) { console.log(`\n${failures.length} failed`); process.exitCode = 1; }
