// FT-015: a course downloaded for offline study in the browser. Two lecture notebooks drawn on
// real uploaded PDFs and a deck. The course page's Download for offline with one PDF's download
// failing: partly downloaded, the missing PDF named; Retry missing: ready. Then no network and a
// cold reload: the PDF notebook opens and draws its page, and a card is reviewed (saved here).
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { BASE, createRoom } from "./devices.mjs";
import { pdf } from "./pdf-fixture.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("course-offline", { base: BASE });
  const t = Date.now();
  const course = `course-${t}`, nbA = `nbA-${t}`, nbB = `nbB-${t}`;

  const { mac, close } = await room.devices();
  const page = mac.page;
  try {
    const [docA, docB] = await Promise.all([
      room.upload(pdf("Lecture A"), "lectureA.pdf", nbA),
      room.upload(pdf("Lecture B"), "lectureB.pdf", nbB),
    ]);
    const row = (id, kind, notebookId, data, n, parentId = "") => ({ id, kind, notebookId, parentId, deleted: 0, hlc: `${t}-${String(n).padStart(4, "0")}-seed`, data });
    const section = (id, nb, documentId, name, n) => row(id, "section", nb, { order: 0, blocks: [], template: "plain", createdAt: t, minHeight: 792, pdf: { documentId, name, page: 1, height: 792, width: 612 } }, n);
    await room.api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, events: [], changes: [
      row(course, "folder", course, { name: "FT-015 course", createdAt: t }, 1),
      row(nbA, "notebook", nbA, { title: "Lecture A", createdAt: t, folderId: course }, 2),
      row(nbB, "notebook", nbB, { title: "Lecture B", createdAt: t, folderId: course }, 3),
      section(`${nbA}-s`, nbA, docA, "lectureA.pdf", 4), section(`${nbB}-s`, nbB, docB, "lectureB.pdf", 5),
      row(`${nbA}-c1`, "card", nbA, { type: "basic", front: "What is in lecture A?", back: "Lecture A", createdAt: t }, 6),
      row(`${nbA}-c2`, "card", nbA, { type: "basic", front: "What is in lecture B?", back: "Lecture B", createdAt: t + 1 }, 7),
    ] }) });

    // Download with lecture B's PDF failing: partly downloaded, lecture B named.
    await page.goto(`${room.base}/sources?course=${course}`);
    const panel = page.locator("[data-course-offline]");
    await panel.waitFor({ timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector("[data-course-offline]")?.textContent?.includes("of 2 PDFs"), null, { timeout: 30_000 });
    await page.route(`**/api/pdfs?id=${docB}`, (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Storage is unavailable" }) }));
    await page.locator("[data-course-download]").click();
    await page.locator('[data-course-offline="partial"]').waitFor({ timeout: 30_000 });
    const missing = await page.locator("[data-missing-pdf]").allInnerTexts();
    assert.equal(missing.length, 1, missing.join(" | "));
    assert.match(missing[0], /lectureB\.pdf in Lecture B — Storage is unavailable/);
    assert.match(await panel.innerText(), /1 of 2 PDFs/);
    console.log(`✓ A download with one PDF failing is partial and names it: "${missing[0]}"`);

    // Retry missing: only lecture B fetched, now ready.
    await page.unroute(`**/api/pdfs?id=${docB}`);
    const asked = [];
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname === "/api/pdfs" && r.method() === "GET") asked.push(u.searchParams.get("id")); });
    await page.getByRole("button", { name: "Retry missing" }).click();
    await page.locator('[data-course-offline="ready"]').waitFor({ timeout: 30_000 });
    assert.deepEqual(asked, [docB]);
    console.log("✓ Retry missing fetched only lecture B; the course is ready offline");

    // No network, a cold reload of the notebook: its page is drawn from the downloaded PDF.
    await room.offlineReady(page);
    await mac.ctx.setOffline(true);
    await page.goto(`${room.base}/notebook?id=${nbB}`).catch(() => {});
    await page.reload();
    const drawn = await page.waitForFunction(() => {
      // Drawn on a canvas where ImageBitmap works (desktop), else as an <img> (PdfBackground.tsx).
      const bg = document.querySelector("[data-pdf-background]");
      const img = bg?.querySelector("img");
      const canvas = bg?.querySelector("canvas");
      return (!!img && img.complete && img.naturalWidth > 0) || (!!canvas && canvas.width > 0 && canvas.style.display !== "none");
    }, null, { timeout: 30_000 }).then(() => true, () => false);
    assert.ok(drawn, "the offline notebook drew its PDF page");
    assert.equal(await page.getByText(/PDF unavailable|couldn.t load/i).count(), 0);
    console.log("✓ Offline after a cold reload, Lecture B's notebook draws its PDF page");

    // And a card reviewed, saved on this device for later.
    await page.goto(`${room.base}/cards?notebook=${nbA}`).catch(() => {});
    await page.getByText("What is in lecture A?").first().waitFor({ timeout: 30_000 });
    await page.keyboard.press("Space");
    await page.getByRole("button", { name: /^Good/ }).waitFor();
    await page.getByRole("button", { name: /^Good/ }).click();

    const saved = await page.waitForFunction(async (id) => {
      const db = await new Promise((ok) => { const q = indexedDB.open("padsync"); q.onsuccess = () => ok(q.result); });
      const rs = await new Promise((ok) => { const q = db.transaction("entities").objectStore("entities").index("kind").getAll("cardstate"); q.onsuccess = () => ok(q.result); });
      db.close();
      return rs.some((r) => r.parentId === id && r.dirty === 1);
    }, `${nbA}-c1`, { timeout: 15_000 }).then(() => true, () => false);
    assert.ok(saved, "the offline review is saved, waiting to sync");
    console.log("✓ Offline, a card from the course was reviewed and saved");
  } catch (err) {
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/course-offline-failed.png` }).catch(() => {});
    throw err;
  } finally {
    await close();
    if (owns) await room.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err); process.exit(1); });
}
