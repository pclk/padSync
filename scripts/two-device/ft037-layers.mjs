// FT-037: handwriting layers across devices. On the iPad: Attempt 1, then a new attempt (Attempt 1
// hidden), Attempt 2 drawn over the same spot, and the eraser there takes only Attempt 2's ink. On
// the Mac, through its own layer control: Corrections added and drawn. Back on the iPad: writing on
// Attempt 2 with Corrections overlaid faintly. Both reopen cold: every stroke on its layer in all
// three stores, and the iPad still shows the same view.
// Run with `npm run build` done (see README.md):  node scripts/two-device/ft037-layers.mjs
import { pathToFileURL } from "node:url";
import { restOnLeftEdge } from "./devices.mjs";
import { checker, harness, macDraw, readIndexedDb, until } from "./native-harness.mjs";

const line = (y, x0 = 140) => Array.from({ length: 16 }, (_, i) => [x0 + i * 14, y + Math.sin(i / 3) * 10]);
const layerOf = (r) => r.data.layerId ?? "default";

export async function run(h, { check } = checker()) {
  const { id: notebook, sectionId } = await h.ipad.action("createNotebook", { title: "FT-037" });
  await h.ipad.action("openNotebook", { id: notebook });
  const first = await h.ipad.action("drawStroke", { sectionId, points: line(260) });
  check(first.saved, "Attempt 1 drawn on the iPad", first.id);
  await h.ipad.action("syncNow");
  // The Mac has the notebook open from here on, so it sees every change (a fresh device's snapshot
  // leaves erased ink out).
  let mac = h.mac;
  await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  check(!!(await until(async () => (await readIndexedDb(mac.page, notebook)).some((r) => r.id === first.id), 30_000)), "the Mac has Attempt 1");

  // A new attempt: Attempt 1 hidden, writing on Attempt 2.
  const added = await h.ipad.action("addLayer", { kind: "attempt" });
  const a2 = added.activeLayerId;
  check(a2 !== "default" && added.layers.some((l) => l.id === a2 && l.name === "Attempt 2"), "the iPad added Attempt 2 and writes on it", JSON.stringify(added.layers));
  let shown = (await until(async () => { const r = await h.ipad.rendered(sectionId); return r.mounted && r.strokes.length === 0 ? r : null; }, 10_000))?.value;
  check(!!shown?.layers && !shown.layers.visible && !shown.layers.faint, "Attempt 1 is hidden: nothing on the canvas or under it");
  const second = await h.ipad.action("drawStroke", { sectionId, points: line(260) });
  check(second.saved, "Attempt 2 drawn over the same spot");
  let rows = await h.ipad.rows(notebook);
  check(layerOf(rows.find((r) => r.id === second.id)) === a2 && layerOf(rows.find((r) => r.id === first.id)) === "default", "each stroke is stored on its layer");

  // The eraser over the spot both attempts share (PencilKit erasing what's on its canvas): Attempt
  // 2's goes, Attempt 1's stays.
  await h.ipad.action("eraserPass", { sectionId, points: [[120, 262], [400, 262]], canvasKeeps: false });
  rows = await h.ipad.rows(notebook);
  check(rows.find((r) => r.id === second.id)?.deleted === true, "the eraser took Attempt 2's stroke");
  check(rows.find((r) => r.id === first.id)?.deleted === false, "Attempt 1's stroke under it is untouched");
  const keep = await h.ipad.action("drawStroke", { sectionId, points: line(480) });
  check(keep.saved, "Attempt 2 drawn again, below");
  await h.ipad.action("syncNow");

  // The Mac: the layers came with the notebook; it adds Corrections through its layer control and draws.
  check(!!(await until(async () => (await readIndexedDb(mac.page, notebook)).some((r) => r.id === keep.id), 30_000)), "the Mac has Attempt 2");
  await until(() => mac.page.locator(`[data-section-id="${sectionId}"]`).count(), 20_000);
  // The desktop's drawing tools wait past the window's left edge.
  await restOnLeftEdge(mac.page);
  const expand = mac.page.getByRole("button", { name: "Expand tools", exact: true });
  if (await expand.isVisible()) await expand.click();
  await until(() => mac.page.locator("[data-layer-control]").first().isVisible(), 15_000);
  await mac.page.locator("[data-layer-control]").first().click();
  const listed = await mac.page.locator('[role="dialog"][aria-label="Handwriting layers"] [data-layer]').count();
  check(listed === 2, "the Mac shows the iPad's two layers", `${listed}`);
  await mac.page.getByRole("button", { name: "+ Corrections" }).click();
  await mac.page.keyboard.press("Escape");
  const nbRow = await until(async () => (await readIndexedDb(mac.page, notebook)).find((r) => r.id === notebook && (r.data.layers ?? []).some((l) => l.kind === "correction")), 15_000);
  const c1 = nbRow?.value.data.layers.find((l) => l.kind === "correction").id;
  check(!!c1, "the Mac added Corrections", c1);
  const before = new Set((await readIndexedDb(mac.page, notebook)).filter((r) => r.kind === "stroke").map((r) => r.id));
  await macDraw(mac.page, sectionId, { y: 0.4 });
  const fix = await until(async () => (await readIndexedDb(mac.page, notebook)).find((r) => r.kind === "stroke" && !before.has(r.id)), 15_000);
  check(fix && layerOf(fix.value) === c1, "the Mac's correction is on Corrections", fix ? layerOf(fix.value) : "none");

  // The iPad: Attempt 2 active, Corrections faint under it, Attempt 1 hidden.
  check(!!(await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === fix?.value.id), 30_000)), "the iPad has the correction");
  await h.ipad.action("setLayerView", { activeLayerId: a2, hiddenLayerIds: ["default"], overlayLayerIds: [c1], overlayOpacity: 0.3 });
  shown = (await until(async () => { const r = await h.ipad.rendered(sectionId); return r.layers?.faint ? r : null; }, 10_000))?.value;
  check(!!shown && Math.abs(shown.layers.faintAlpha - 0.3) < 0.01, "Corrections drawn faintly under the iPad's canvas", shown ? JSON.stringify(shown.layers) : "");
  check(!!shown && shown.strokes.map((s) => s.id).join() === keep.id, "the iPad's canvas holds only Attempt 2's live ink", shown ? shown.strokes.map((s) => s.id).join() : "");
  const conv = await h.converge(notebook);
  check(conv.ok, "the three stores agree", conv.ok ? JSON.stringify(conv.summary) : JSON.stringify(conv.firstMismatch));

  // Cold reopen both.
  await h.ipad.relaunch();
  await h.ipad.action("openNotebook", { id: notebook });
  mac = await h.reopenMac();
  await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const cold = await h.converge(notebook, 20_000);
  check(cold.ok, "the three stores agree after both reopen cold", cold.ok ? JSON.stringify(cold.summary) : JSON.stringify(cold.firstMismatch));
  const ipadRows = await h.ipad.rows(notebook), macRows = await readIndexedDb(mac.page, notebook);
  const expect = { [first.id]: ["default", false], [second.id]: [a2, true], [keep.id]: [a2, false], [fix.value.id]: [c1, false] };
  for (const [id, [layer, gone]] of Object.entries(expect)) {
    const i = ipadRows.find((r) => r.id === id), m = macRows.find((r) => r.id === id);
    check(!!i && !!m && layerOf(i) === layer && layerOf(m) === layer && !!i.deleted === gone && !!m.deleted === gone, `${id} on ${layer}${gone ? ", erased" : ""}, on both`);
  }
  shown = (await until(async () => { const r = await h.ipad.rendered(sectionId); return r.mounted && r.layers?.faint ? r : null; }, 15_000))?.value;
  check(!!shown && shown.layers.activeLayerId === a2 && shown.strokes.map((s) => s.id).join() === keep.id, "the reopened iPad still writes on Attempt 2 with Corrections faint", shown ? JSON.stringify(shown.layers) : "");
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
