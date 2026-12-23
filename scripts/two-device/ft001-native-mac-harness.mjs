// FT-001: the native iPad (simulator) and a signed-in Mac against a room of their own, and the
// three stores (iPad SQLite, Mac IndexedDB, Worker) compared row by row after cold reopens.
//   A. a notebook and stroke made on the iPad; the Mac recolours, resizes and moves the stroke; the
//      iPad's canvas shows the Mac's colour and geometry after relaunch (PS-054).
//   B. a stroke drawn on the Mac; the iPad erases it; the same tombstone everywhere.
// Run with `npm run build` done (see README.md):  node scripts/two-device/ft001-native-mac-harness.mjs
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { bbox, normColor, strokeXY } from "./compare.mjs";
import { checker, harness, macDraw, macEditSelection, readIndexedDb, until } from "./native-harness.mjs";

const RED = "#dc2626";

export async function run(h, { check } = checker()) {
  // --- A. iPad → Mac → iPad -------------------------------------------------------------------
  const { id: notebook, sectionId } = await h.ipad.action("createNotebook", { title: "FT-001" });
  await h.ipad.action("openNotebook", { id: notebook });
  const drawn = await h.ipad.action("drawStroke", { sectionId, points: Array.from({ length: 20 }, (_, i) => [120 + i * 12, 200 + Math.sin(i / 3) * 20]), color: "#1d4ed8", width: 3 });
  check(!!drawn.id && drawn.saved, "the iPad drew and saved a stroke", drawn.id ?? "no id");
  await h.ipad.action("syncNow");

  const mac = h.mac;
  await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const onMac = await until(async () => (await readIndexedDb(mac.page, notebook)).find((r) => r.id === drawn.id), 30_000);
  check(!!onMac, "the Mac has the iPad's stroke under the same id", onMac ? `${onMac.ms} ms` : "not after 30 s");
  const first = await h.converge(notebook);
  check(first.ok, "the three stores agree after the iPad's stroke", first.ok ? `${first.ms} ms, ${JSON.stringify(first.summary)}` : JSON.stringify(first.firstMismatch));

  // The Mac recolours it, makes it 1.5× bigger and moves it 60 px right, 40 down: the lasso's own edits.
  await until(() => mac.page.locator(`[data-section-id="${sectionId}"]`).count(), 15_000);
  await macEditSelection(mac.page, sectionId, [drawn.id], async () => {
    const ed = window.__padsyncEditor;
    await ed.controller.recolorSelection("#dc2626");
    const sel = ed.controller.selection;
    const b = sel.box, w = b.maxX - b.minX, hgt = b.maxY - b.minY;
    await ed.controller.transformSelection(b, { minX: b.minX + 60, minY: b.minY + 40, maxX: b.minX + 60 + w * 1.5, maxY: b.minY + 40 + hgt * 1.5 });
  });
  const edited = await until(async () => {
    const r = (await h.ipad.rows(notebook)).find((x) => x.id === drawn.id);
    return r && normColor(r.data.color) === RED ? r : null;
  }, 30_000);
  check(!!edited, "the iPad's store has the Mac's recolour", edited ? `${edited.ms} ms` : "not after 30 s");
  const afterEdit = await h.converge(notebook);
  check(afterEdit.ok, "the three stores agree after the Mac's edit", afterEdit.ok ? `${afterEdit.ms} ms` : JSON.stringify(afterEdit.firstMismatch));

  // Cold reopen both: the app terminated and launched again, the browser closed and opened again.
  await h.ipad.relaunch();
  await h.ipad.action("openNotebook", { id: notebook });
  const mac2 = await h.reopenMac();
  await mac2.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const reopened = await h.converge(notebook, 20_000);
  check(reopened.ok, "the three stores agree after both reopen cold", reopened.ok ? JSON.stringify(reopened.summary) : JSON.stringify(reopened.firstMismatch));

  // What the iPad's canvas draws is the Mac's colour and geometry, not a stale PencilKit copy (PS-054).
  const canonical = (await h.ipad.rows(notebook)).find((r) => r.id === drawn.id);
  const box = bbox(strokeXY(canonical.data));
  const shown = (await h.ipad.rendered(sectionId)).strokes.find((s) => s.id === drawn.id);
  check(!!shown && normColor(shown.color) === RED, "the reopened iPad draws the stroke in the Mac's colour", shown ? shown.color : "not on the canvas");
  // Render bounds include the pen's width: within a few points of the stored geometry.
  const near = shown && box && shown.bounds.every((v, i) => Math.abs(v - box[i]) <= 12);
  check(!!near, "the reopened iPad draws the stroke where the Mac moved and resized it", shown ? `canvas ${shown.bounds} vs stored ${box?.map((v) => Math.round(v))}` : "");

  // --- B. Mac → iPad erase ---------------------------------------------------------------------
  const before = new Set((await readIndexedDb(mac2.page, notebook)).filter((r) => r.kind === "stroke").map((r) => r.id));
  await macDraw(mac2.page, sectionId, { y: 0.75 });
  const macStroke = await until(async () => (await readIndexedDb(mac2.page, notebook)).find((r) => r.kind === "stroke" && !before.has(r.id)), 15_000);
  check(!!macStroke, "the Mac drew a stroke", macStroke?.value.id ?? "none");
  if (macStroke) {
    const sid = macStroke.value.id;
    const arrived = await until(async () => (await h.ipad.rendered(sectionId)).strokes.some((s) => s.id === sid), 30_000);
    check(!!arrived, "the iPad's canvas has the Mac's stroke", arrived ? `${arrived.ms} ms` : "not after 30 s");
    const erased = await h.ipad.action("eraseStroke", { sectionId, id: sid });
    check(erased.saved, "the iPad erased it");
    await h.ipad.action("syncNow");
    const gone = await until(async () => (await readIndexedDb(mac2.page, notebook)).find((r) => r.id === sid)?.deleted, 30_000);
    check(!!gone, "the Mac has the iPad's erase on the same id", gone ? `${gone.ms} ms` : "still live");
    await h.ipad.relaunch();
    await h.ipad.action("openNotebook", { id: notebook });
    const mac3 = await h.reopenMac();
    await mac3.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
    const end = await h.converge(notebook, 20_000);
    check(end.ok, "the three stores agree on the tombstone after both reopen cold", end.ok ? JSON.stringify(end.summary) : JSON.stringify(end.firstMismatch));
    const rows = await h.ipad.rows(notebook);
    check(rows.find((r) => r.id === sid)?.deleted === true, "the erased stroke is a tombstone in the iPad's store");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { check, done } = checker();
  const h = await harness();
  try {
    await run(h, { check });
  } catch (e) {
    check(false, "the run finished", e.stack ?? String(e));
  } finally {
    const work = h.work;
    await h.close();
    check(process.env.KEEP || !existsSync(work), "the run's room and profiles are gone");
  }
  done();
}
