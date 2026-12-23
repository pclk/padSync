// FT-014: page history across devices. A stroke erased on one device and brought back from page
// history comes back under its own id everywhere, later unrelated edits untouched, and stays after
// both reopen cold; the three stores (iPad SQLite, Mac IndexedDB, Worker) agree.
//   A. the iPad erases A, the Mac draws B, the iPad restores A (its page history action).
//   B. the Mac erases C, the iPad draws D, the Mac restores C through Page history's own dialog.
// Run with `npm run build` done (see README.md):  node scripts/two-device/ft014-history-restore.mjs
import { pathToFileURL } from "node:url";
import { checker, harness, macDraw, macEditSelection, readIndexedDb, until, wait } from "./native-harness.mjs";

const line = (y) => Array.from({ length: 16 }, (_, i) => [140 + i * 14, y + Math.sin(i / 3) * 12]);
const row = async (page, nb, id) => (await readIndexedDb(page, nb)).find((r) => r.id === id);
const same = (a, b) => !!a && !!b && a.hlc === b.hlc && a.deleted === b.deleted && JSON.stringify(a.data) === JSON.stringify(b.data);

export async function run(h, { check } = checker()) {
  const { id: notebook, sectionId } = await h.ipad.action("createNotebook", { title: "FT-014" });
  await h.ipad.action("openNotebook", { id: notebook });
  const a = await h.ipad.action("drawStroke", { sectionId, points: line(200) });
  check(a.saved, "the iPad drew A", a.id);
  await h.ipad.action("syncNow");
  let mac = h.mac;
  await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  check(!!(await until(() => row(mac.page, notebook, a.id), 30_000)), "the Mac has A");

  // --- A. erase on the iPad, an unrelated stroke on the Mac, restore on the iPad ----------------
  await wait(50);
  check((await h.ipad.action("eraseStroke", { sectionId, id: a.id })).saved, "the iPad erased A");
  await h.ipad.action("syncNow");
  check(!!(await until(async () => (await row(mac.page, notebook, a.id))?.deleted, 30_000)), "the Mac has A erased");
  await until(() => mac.page.locator(`[data-section-id="${sectionId}"]`).count(), 15_000);
  const strokesBefore = new Set((await readIndexedDb(mac.page, notebook)).filter((r) => r.kind === "stroke").map((r) => r.id));
  await macDraw(mac.page, sectionId, { y: 0.7 });
  const b = await until(async () => (await readIndexedDb(mac.page, notebook)).find((r) => r.kind === "stroke" && !strokesBefore.has(r.id)), 15_000);
  check(!!b, "the Mac drew B after the erase");
  const bId = b.value.id;
  check(!!(await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === bId && !r.deleted), 30_000)), "the iPad has B");
  const bBefore = await until(async () => { const r = await row(mac.page, notebook, bId); return r && !r.dirty ? r : null; }, 15_000);

  const restored = await h.ipad.action("restoreFromHistory", { sectionId, id: a.id });
  check(restored.restored === 1, "the iPad restored A from page history", JSON.stringify(restored));
  await h.ipad.action("syncNow");
  const backOnMac = await until(async () => { const r = await row(mac.page, notebook, a.id); return r && !r.deleted ? r : null; }, 30_000);
  check(!!backOnMac, "the Mac has A back under its own id", backOnMac ? `${backOnMac.ms} ms` : "still erased");
  check(same(await row(mac.page, notebook, bId), bBefore.value), "B is exactly as it was on the Mac");
  const convA = await h.converge(notebook);
  check(convA.ok, "the three stores agree after the iPad's restore", convA.ok ? JSON.stringify(convA.summary) : JSON.stringify(convA.firstMismatch));

  // --- B. erase on the Mac, an unrelated stroke on the iPad, restore through the Mac's dialog -----
  const c = await h.ipad.action("drawStroke", { sectionId, points: line(420) });
  check(c.saved, "the iPad drew C", c.id);
  await h.ipad.action("syncNow");
  check(!!(await until(async () => { const r = await row(mac.page, notebook, c.id); return r && !r.deleted; }, 30_000)), "the Mac has C");
  await wait(50);
  await macEditSelection(mac.page, sectionId, [c.id], async () => { await window.__padsyncEditor.controller.deleteSelection(); });
  check(!!(await until(async () => (await h.ipad.rows(notebook)).find((r) => r.id === c.id)?.deleted, 30_000)), "the iPad has C erased by the Mac");
  await wait(50);
  const d = await h.ipad.action("drawStroke", { sectionId, points: line(620) });
  check(d.saved, "the iPad drew D after the erase", d.id);
  await h.ipad.action("syncNow");
  check(!!(await until(() => row(mac.page, notebook, d.id), 30_000)), "the Mac has D");
  const dBefore = (await h.ipad.rows(notebook)).find((r) => r.id === d.id);

  // Page history on the Mac: Section actions → Page history, one step further back than it opens
  // (before C was erased), tick C, Restore selected.
  const panelTab = mac.page.getByRole("tab", { name: "contents" });
  if (await panelTab.count()) await panelTab.click();
  else { await mac.page.keyboard.press("Escape"); }
  await mac.page.getByRole("button", { name: "Section actions" }).click();
  await mac.page.locator("[data-open-history]").click();
  const slider = mac.page.getByRole("slider", { name: "Moment" });
  await slider.waitFor({ timeout: 15_000 });
  await slider.focus();
  await mac.page.keyboard.press("ArrowLeft");
  const item = mac.page.locator('[data-history-item="stroke"]');
  await until(async () => (await item.count()) === 1, 10_000);
  const listed = await item.count();
  check(listed === 1, "the Mac's page history lists the one stroke erased since then", `${listed} listed`);
  await item.locator("input").check();
  await mac.page.getByRole("button", { name: "Restore selected" }).click();
  await mac.page.getByText(/Restored 1 item/).waitFor({ timeout: 10_000 });
  check(true, "the Mac restored C through Page history");
  await mac.page.getByRole("button", { name: "Close" }).click();
  const cOnIpad = await until(async () => (await h.ipad.rendered(sectionId)).strokes.some((s) => s.id === c.id), 30_000);
  check(!!cOnIpad, "the iPad's canvas has C back", cOnIpad ? `${cOnIpad.ms} ms` : "not after 30 s");
  const dAfter = (await h.ipad.rows(notebook)).find((r) => r.id === d.id);
  check(dAfter?.hlc === dBefore?.hlc && !dAfter?.deleted, "D is exactly as it was on the iPad");
  const convB = await h.converge(notebook);
  check(convB.ok, "the three stores agree after the Mac's restore", convB.ok ? JSON.stringify(convB.summary) : JSON.stringify(convB.firstMismatch));

  // --- Cold reopen both ---------------------------------------------------------------------------
  await h.ipad.relaunch();
  await h.ipad.action("openNotebook", { id: notebook });
  mac = await h.reopenMac();
  await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const cold = await h.converge(notebook, 20_000);
  check(cold.ok, "the three stores agree after both reopen cold", cold.ok ? JSON.stringify(cold.summary) : JSON.stringify(cold.firstMismatch));
  const canvas = await until(async () => { const r = await h.ipad.rendered(sectionId); return [a.id, bId, c.id, d.id].every((id) => r.strokes.some((s) => s.id === id)) ? r : null; }, 20_000);
  check(!!canvas, "the reopened iPad draws A, B, C and D");
  const macRows = await readIndexedDb(mac.page, notebook);
  check([a.id, bId, c.id, d.id].every((id) => macRows.find((r) => r.id === id && !r.deleted)), "the reopened Mac has A, B, C and D live");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { check, done } = checker();
  const h = await harness();
  try {
    await run(h, { check });
  } catch (e) {
    check(false, "the run finished", e.stack ?? String(e));
  } finally {
    await h.close();
  }
  done();
}
