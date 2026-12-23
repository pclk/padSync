// FT-005 across devices: the iPad's eraser crosses a stroke's bounds but PencilKit keeps the stroke
// (a near miss, or a touch the system cancelled). The stroke was saved erased as the eraser passed,
// so other devices saw it go; once the canvas keeps it, it must come back everywhere: live on the
// iPad and the Mac, and in the Worker, after both reopen cold (PS-052).
//   node scripts/two-device/ft005-near-miss.mjs   (npm run build done; see README.md)
import { pathToFileURL } from "node:url";
import { checker, harness, readIndexedDb, until } from "./native-harness.mjs";

export async function run(h, { check } = checker()) {
  const { id: notebook, sectionId } = await h.ipad.action("createNotebook", { title: "FT-005 near miss" });
  await h.ipad.action("openNotebook", { id: notebook });
  const target = await h.ipad.action("drawStroke", { sectionId, points: Array.from({ length: 10 }, (_, i) => [200 + i * 20, 300]), width: 3 });
  await h.ipad.action("syncNow");
  await h.mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  await until(async () => (await readIndexedDb(h.mac.page, notebook)).some((r) => r.id === target.id && !r.deleted), 20_000);

  const pass = await h.ipad.action("eraserPass", { sectionId, points: [[250, 300], [320, 300]], canvasKeeps: true });
  check(pass.provisionallyErased.includes(target.id), "the eraser saved the stroke erased as it passed", JSON.stringify(pass));
  await h.ipad.action("syncNow");
  const live = await until(async () => (await h.ipad.rows(notebook)).find((r) => r.id === target.id)?.deleted === false, 10_000);
  check(!!live, "the canvas kept it, so the iPad's store has it live again");
  const macLive = await until(async () => { const r = (await readIndexedDb(h.mac.page, notebook)).find((x) => x.id === target.id); return r && !r.deleted; }, 20_000);
  check(!!macLive, "…and so does the Mac");

  await h.ipad.relaunch();
  await h.ipad.action("openNotebook", { id: notebook });
  const mac = await h.reopenMac();
  await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const end = await h.converge(notebook, 30_000);
  check(end.ok, "the three stores agree after both reopen cold", end.ok ? JSON.stringify(end.summary) : JSON.stringify(end.firstMismatch));
  const rendered = (await h.ipad.rendered(sectionId)).strokes.some((s) => s.id === target.id);
  check(rendered, "the reopened iPad draws it");
  const onMac = (await readIndexedDb(mac.page, notebook)).find((r) => r.id === target.id);
  check(!!onMac && !onMac.deleted, "the reopened Mac has it live");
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
