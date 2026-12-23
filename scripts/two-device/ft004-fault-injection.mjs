// FT-004: storage and upload failures at known commit boundaries, end to end. Each must end in
// durable success or an explicit, recoverable failure; after the retry and a cold reopen every
// intended row exists exactly once in the iPad's SQLite, the Mac's IndexedDB and the Worker, and an
// unrelated edit keeps syncing throughout.
//   1. native ink save fails (PS-039): not tracked as saved, shown as unsaved; retried; exactly once.
//   2. native store can't open at launch (PS-051): editing refused, nothing kept in memory as saved;
//      the next launch opens it and editing and sync work.
//   3. web ink write fails (PS-024): the Mac shows it unsaved; Retry stores it once.
//   4. a PDF upload's second part fails (PS-001, PS-066): the import says so and leaves no notebook
//      or ready PDF; importing again gives exactly one notebook and one readable PDF.
//   5. an oversized row waiting on the Mac (PS-038): set aside, and an edit in another notebook
//      still reaches the iPad.
// Native text box drafts (PS-049) are covered by SaveFailureTests in ios/PadSyncTests.
//   node scripts/two-device/ft004-fault-injection.mjs   (npm run build done; see README.md)
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bbox, strokeXY } from "./compare.mjs";
import { checker, harness, macDraw, readIndexedDb, readWorker, until, wait } from "./native-harness.mjs";

const line = (y) => Array.from({ length: 8 }, (_, k) => [80 + k * 20, y + (k % 2) * 8]);
const key = (r) => JSON.stringify(bbox(strokeXY(r.data))?.map((v) => Math.round(v)));
/** How many live strokes in `rows` have the same geometry as `row` (a duplicate under another id counts). */
const copies = (rows, row) => rows.filter((r) => r.kind === "stroke" && !r.deleted && key(r) === key(row)).length;
const once = (c) => c.sqlite === 1 && c.indexeddb === 1 && c.worker === 1;

/** A valid one-page PDF padded past one upload part (8 MB) with an unreferenced stream. */
function bigPdf(file) {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
  ];
  const text = Buffer.from("BT /F1 24 Tf 72 700 Td (FT-004) Tj ET");
  const pad = Buffer.alloc(9 * 1024 * 1024, 0x30);
  const parts = [Buffer.from("%PDF-1.4\n")];
  let length = parts[0].length;
  const offsets = [];
  const push = (buf) => { parts.push(buf); length += buf.length; };
  const add = (body) => {
    offsets.push(length);
    push(Buffer.from(`${offsets.length} 0 obj\n`));
    push(body);
    push(Buffer.from("\nendobj\n"));
  };
  objs.forEach((o) => add(Buffer.from(o)));
  add(Buffer.concat([Buffer.from(`<< /Length ${text.length} >>\nstream\n`), text, Buffer.from("\nendstream")]));
  add(Buffer.concat([Buffer.from(`<< /Length ${pad.length} >>\nstream\n`), pad, Buffer.from("\nendstream")]));
  const xref = length;
  push(Buffer.from(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`));
  push(Buffer.from(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  const out = Buffer.concat(parts);
  writeFileSync(file, out);
  return out.length;
}

export async function run(h, { check } = checker()) {
  async function counts(notebook, row) {
    const [sqlite, indexeddb, worker] = await Promise.all([h.ipad.rows(notebook), readIndexedDb(h.mac.page, notebook), readWorker(h.macBase, h.session, notebook)]);
    return { sqlite: copies(sqlite, row), indexeddb: copies(indexeddb, row), worker: copies(worker, row) };
  }

  async function macOpen(notebook, sectionId) {
    const page = h.mac.page;
    await page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
    await page.evaluate((id) => document.querySelector(`[data-section-slot="${id}"]`)?.scrollIntoView({ block: "center" }), sectionId);
    await until(() => page.locator(`[data-section-id="${sectionId}"]`).count(), 15_000);
    await wait(300);
  }

  const { id: notebook, sectionIds } = await h.ipad.action("createNotebook", { title: "FT-004", sections: 3 });
  const [s1, s2] = sectionIds;
  await h.ipad.action("openNotebook", { id: notebook });
  await h.ipad.action("syncNow");
  await macOpen(notebook, s1);

  // --- 1. Native ink save fails -----------------------------------------------------------------
  console.log("\n1. Native ink save fails (PS-039)");
  await h.ipad.action("fault", { failSaves: 1 });
  const failed = await h.ipad.action("drawStroke", { sectionId: s1, points: line(120) });
  check(!failed.saved && failed.unsaved, "the failed save is reported, and the section shows its ink as unsaved", JSON.stringify(failed));
  const notStored = (await h.ipad.rows(notebook)).filter((r) => r.kind === "stroke").length;
  check(notStored === 0, "nothing was stored as if saved", `${notStored} stroke rows`);
  await h.ipad.action("fault", { failSaves: 0 });
  const retried = await h.ipad.action("retryUnsaved");
  check(retried.unsaved.length === 0, "the retry stores it", JSON.stringify(retried));
  const s3 = await h.ipad.action("drawStroke", { sectionId: s1, points: line(300) });
  check(s3.saved, "the next stroke saves normally");
  await h.ipad.action("syncNow");
  const firstRow = (await h.ipad.rows(notebook)).find((r) => r.kind === "stroke" && r.id !== s3.id);
  await h.ipad.relaunch();
  await h.ipad.action("openNotebook", { id: notebook });
  await h.reopenMac();
  await macOpen(notebook, s1);
  const c1 = await until(async () => { const c = await counts(notebook, firstRow); return once(c) ? c : null; }, 30_000);
  check(!!c1, "after cold reopens, the retried stroke exists exactly once in all three stores", JSON.stringify(c1?.value ?? (await counts(notebook, firstRow))));
  const s3row = (await h.ipad.rows(notebook)).find((r) => r.id === s3.id);
  const c3 = await counts(notebook, s3row);
  check(once(c3), "…and so does the stroke drawn after it", JSON.stringify(c3));

  // --- 2. Native store can't open -----------------------------------------------------------------
  console.log("\n2. Native store can't open at launch (PS-051)");
  await h.ipad.relaunch(["-testFailOpen"]);
  const health = await h.ipad.health();
  check(health.durable === false && !!health.storageError, "the app reports the store couldn't open", JSON.stringify(health));
  const refused = await h.ipad.action("createNotebook", { title: "should not exist" }).then(() => null, (e) => e.message);
  check(!!refused, "editing is refused rather than kept in memory as saved", refused ?? "it accepted a notebook");
  await h.ipad.relaunch([]);
  const healthy = await h.ipad.health();
  check(healthy.durable === true, "the next launch opens the store");
  await h.ipad.action("openNotebook", { id: notebook });
  const after = await h.ipad.action("drawStroke", { sectionId: s2, points: line(200) });
  await h.ipad.action("syncNow");
  const reached = await until(async () => (await readWorker(h.macBase, h.session, notebook)).some((r) => r.id === after.id), 20_000);
  check(after.saved && !!reached, "editing and sync work again", reached ? `${reached.ms} ms` : "not in the room");

  // --- 3. Web ink write fails ----------------------------------------------------------------------
  console.log("\n3. Web ink write fails (PS-024)");
  await macOpen(notebook, s2);
  const page = h.mac.page;
  await page.evaluate(() => {
    // The next write of a stroke row to IndexedDB fails, as a full disk would.
    window.__failStroke = 1;
    for (const m of ["put", "add"]) {
      const orig = IDBObjectStore.prototype[m];
      IDBObjectStore.prototype[m] = function (value, ...rest) {
        if (window.__failStroke > 0 && this.name === "entities" && value?.kind === "stroke") {
          window.__failStroke--;
          throw new DOMException("injected: quota exceeded", "QuotaExceededError");
        }
        return orig.call(this, value, ...rest);
      };
    }
  });
  const beforeIds = new Set((await readIndexedDb(page, notebook)).map((r) => r.id));
  await macDraw(page, s2, { y: 0.7 });
  const banner = await until(() => page.locator("[data-unsaved-ink]").count(), 5_000);
  check(!!banner, "the Mac shows the stroke as not saved, with Retry");
  const stored = (await readIndexedDb(page, notebook)).filter((r) => r.kind === "stroke" && !beforeIds.has(r.id)).length;
  check(stored === 0, "nothing was stored while the write failed", `${stored}`);
  await page.getByRole("button", { name: "Retry save" }).click();
  const saved = await until(async () => (await readIndexedDb(page, notebook)).find((r) => r.kind === "stroke" && !beforeIds.has(r.id)), 10_000);
  check(!!saved && !(await page.locator("[data-unsaved-ink]").count()), "Retry stores it and the notice goes", saved?.value.id ?? "not stored");
  if (saved) {
    const web = saved.value;
    await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === web.id), 30_000);
    await h.ipad.relaunch();
    await h.ipad.action("openNotebook", { id: notebook });
    await h.reopenMac();
    await macOpen(notebook, s2);
    const cw = await until(async () => { const c = await counts(notebook, web); return once(c) ? c : null; }, 30_000);
    check(!!cw, "after cold reopens, the Mac's retried stroke exists exactly once in all three stores", JSON.stringify(cw?.value ?? (await counts(notebook, web))));
  }

  // --- 4. A PDF upload's second part fails -------------------------------------------------------
  console.log("\n4. A PDF upload's second part fails (PS-001, PS-066)");
  const pdf = path.join(h.work, "Lecture FT004.pdf");
  const bytes = bigPdf(pdf);
  h.macProxy.failNext({ method: "PUT", path: /^\/api\/pdfs\/[^/]+\/parts\/2/, status: 503 });
  const importOnce = async () => {
    const p = h.mac.page;
    await p.goto(`${h.macBase}/`, { waitUntil: "load" });
    const input = p.locator("input[type=file]");
    const button = p.getByRole("button", { name: /^Import$/ });
    await until(async () => (await input.count()) || (await button.count()), 30_000);
    if (!(await input.count())) await button.first().click();
    await input.first().waitFor({ state: "attached", timeout: 10_000 });
    await p.setInputFiles("input[type=file]", pdf);
  };
  await importOnce();
  const failedUpload = await until(async () => h.macProxy.log.find((e) => e.injected && /parts\/2/.test(e.path)), 60_000);
  check(!!failedUpload, "the second part's upload failed", failedUpload ? `${bytes} bytes` : "no part 2 seen");
  const told = await until(() => h.mac.page.getByText(/Upload failed|couldn.t import|Couldn.t import/i).count(), 30_000);
  check(!!told, "the import says it failed");
  const failedId = failedUpload?.value.path.split("/")[3];
  const mac = h.mac.page;
  const titled = async () => (await mac.evaluate(() => new Promise((ok) => {
    const r = indexedDB.open("padsync");
    r.onsuccess = () => {
      const q = r.result.transaction("entities").objectStore("entities").index("kind").getAll("notebook");
      q.onsuccess = () => { r.result.close(); ok(q.result); };
    };
  }))).filter((n) => !n.deleted && n.data.title === "Lecture FT004");
  check((await titled()).length === 0, "no notebook was made for the failed upload");
  const pdfState = async (id) => (await fetch(`${h.macBase}/api/pdfs?id=${id}`, { headers: { cookie: `padsync_session=${h.session}` } })).status;
  check(failedId && (await pdfState(failedId)) === 404, "the failed upload left no ready PDF", failedId ? `GET /api/pdfs?id=${failedId} → ${await pdfState(failedId)}` : "");
  await importOnce();
  const made = await until(async () => (await titled()).length > 0, 90_000);
  await wait(500);
  const nbs = await titled();
  check(!!made && nbs.length === 1, "importing again makes exactly one notebook", `${nbs.length}`);
  if (nbs.length) {
    const rows = await readIndexedDb(mac, nbs[0].id);
    const docs = [...new Set(rows.filter((r) => r.kind === "section" && r.data.pdf).map((r) => r.data.pdf.documentId))];
    const res = docs.length === 1 ? await fetch(`${h.macBase}/api/pdfs?id=${docs[0]}`, { headers: { cookie: `padsync_session=${h.session}` } }) : null;
    const meta = res?.ok ? await res.json() : null;
    const file = meta ? await fetch(new URL(meta.url, h.macBase)) : null;
    const size = file?.ok ? (await file.arrayBuffer()).byteLength : 0;
    check(docs.length === 1 && size === bytes, "…with one readable PDF, complete", `${docs.length} document(s), ${size} of ${bytes} bytes`);
  }

  // --- 5. An oversized row waiting on the Mac -----------------------------------------------------
  console.log("\n5. An oversized row waiting on the Mac (PS-038)");
  await macOpen(notebook, s1);
  await h.mac.page.evaluate(() => new Promise((ok, fail) => {
    // A section far over the room's row limit, written straight into the store as an old build might.
    const r = indexedDB.open("padsync");
    r.onsuccess = () => {
      const tx = r.result.transaction("entities", "readwrite");
      const big = "x".repeat(7 * 1024 * 1024); // over the room's 6 MB row limit
      tx.objectStore("entities").put({ id: "huge-section", kind: "section", notebookId: "huge-nb", parentId: "", data: { blocks: [], template: "blank", minHeight: 900, order: 1, createdAt: Date.now(), html: { body: `<p>${big}</p>`, css: "" } }, hlc: `${Date.now()}-0000-macharness`, deleted: 0, dirty: 1 });
      tx.oncomplete = () => { r.result.close(); ok(); };
      tx.onerror = () => fail(tx.error);
    };
  }));
  const beforeMac = new Set((await readIndexedDb(h.mac.page, notebook)).map((r) => r.id));
  await macDraw(h.mac.page, s1, { y: 0.55 });
  const unrelated = await until(async () => (await readIndexedDb(h.mac.page, notebook)).find((r) => r.kind === "stroke" && !beforeMac.has(r.id)), 10_000);
  const arrived = unrelated && await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === unrelated.value.id), 30_000);
  check(!!arrived, "an edit in another notebook still reaches the iPad", arrived ? `${arrived.ms} ms` : "not after 30 s");
  const hugeInRoom = (await readWorker(h.macBase, h.session, "huge-nb")).length;
  check(hugeInRoom === 0, "the oversized row is set aside, not in the room");

  const end = await h.converge(notebook, 30_000);
  check(end.ok, "the three stores agree at the end", end.ok ? JSON.stringify(end.summary) : JSON.stringify(end.firstMismatch));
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
