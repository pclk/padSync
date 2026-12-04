// FT-015: a course downloaded for offline study in the browser. Two lecture notebooks drawn on
// real uploaded PDFs and a deck. The course page's Download for offline with one PDF's download
// failing: partly downloaded, the missing PDF named; Retry missing: ready. Then no network and a
// cold reload: the PDF notebook opens and draws its page, and a card is reviewed (saved here).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BASE, devices, sessionToken } from "./devices.mjs";

const t = Date.now();
const course = `course-${t}`, nbA = `nbA-${t}`, nbB = `nbB-${t}`;
const cookie = "padsync_session=" + sessionToken();

/** A one-page PDF saying `text`, with a correct cross-reference table. */
function pdf(text) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 36 Tf 72 700 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

async function api(path, init = {}) {
  const res = await fetch(BASE + path, { ...init, headers: { "content-type": "application/json", cookie, ...(init.headers ?? {}) } });
  const body = await res.json().catch(() => null);
  assert.ok(res.ok, `${path} ${res.status} ${JSON.stringify(body)}`);
  return body;
}

/** Uploads a PDF as the import does: create, its parts, complete. Returns its document id. */
async function upload(bytes, name, notebookId) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const made = await api("/api/pdfs", { method: "POST", body: JSON.stringify({ action: "create", notebookId, name, size: bytes.length, pageCount: 1, sha256 }) });
  for (const url of made.urls) {
    const res = await fetch(new URL(url, BASE), { method: "PUT", body: bytes });
    assert.ok(res.ok, `part ${res.status}`);
  }
  await api("/api/pdfs", { method: "POST", body: JSON.stringify({ action: "complete", id: made.id }) });
  return made.id;
}

const { mac, close } = await devices();
const page = mac.page;
try {
  const docA = await upload(pdf("Lecture A"), "lectureA.pdf", nbA);
  const docB = await upload(pdf("Lecture B"), "lectureB.pdf", nbB);
  const row = (id, kind, notebookId, data, n, parentId = "") => ({ id, kind, notebookId, parentId, deleted: 0, hlc: `${t}-${String(n).padStart(4, "0")}-seed`, data });
  const section = (id, nb, documentId, name, n) => row(id, "section", nb, { order: 0, blocks: [], template: "plain", createdAt: t, minHeight: 792, pdf: { documentId, name, page: 1, height: 792, width: 612 } }, n);
  await api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, events: [], changes: [
    row(course, "folder", course, { name: "FT-015 course", createdAt: t }, 1),
    row(nbA, "notebook", nbA, { title: "Lecture A", createdAt: t, folderId: course }, 2),
    row(nbB, "notebook", nbB, { title: "Lecture B", createdAt: t, folderId: course }, 3),
    section(`${nbA}-s`, nbA, docA, "lectureA.pdf", 4), section(`${nbB}-s`, nbB, docB, "lectureB.pdf", 5),
    row(`${nbA}-c1`, "card", nbA, { type: "basic", front: "What is in lecture A?", back: "Lecture A", createdAt: t }, 6),
    row(`${nbA}-c2`, "card", nbA, { type: "basic", front: "What is in lecture B?", back: "Lecture B", createdAt: t + 1 }, 7),
  ] }) });

  // Download with lecture B's PDF failing: partly downloaded, lecture B named.
  await page.goto(`${BASE}/sources?course=${course}`);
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
  await mac.ctx.setOffline(true);
  await page.goto(`${BASE}/notebook?id=${nbB}`).catch(() => {});
  await page.reload();
  const drawn = await page.waitForFunction(() => {
    const bg = document.querySelector("[data-pdf-background]");
    const img = bg?.querySelector("img");
    return !!img && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 30_000 }).then(() => true, () => false);
  assert.ok(drawn, "the offline notebook drew its PDF page");
  assert.equal(await page.getByText(/PDF unavailable|couldn.t load/i).count(), 0);
  console.log("✓ Offline after a cold reload, Lecture B's notebook draws its PDF page");

  // And a card reviewed, saved on this device for later.
  await page.goto(`${BASE}/cards?notebook=${nbA}`).catch(() => {});
  await page.getByText("What is in lecture A?").first().waitFor({ timeout: 30_000 });
  await page.keyboard.press("Space");
  await page.getByRole("button", { name: /^Good/ }).waitFor();
  await page.getByRole("button", { name: /^Good/ }).click();

  const saved = await page.waitForFunction(async (id) => {
    const db = await new Promise((ok) => { const q = indexedDB.open("padsync"); q.onsuccess = () => ok(q.result); });
    const rows = await new Promise((ok) => { const q = db.transaction("entities").objectStore("entities").index("kind").getAll("cardstate"); q.onsuccess = () => ok(q.result); });
    db.close();
    return rows.some((r) => r.parentId === id && r.dirty === 1);
  }, `${nbA}-c1`, { timeout: 15_000 }).then(() => true, () => false);
  assert.ok(saved, "the offline review is saved, waiting to sync");
  console.log("✓ Offline, a card from the course was reviewed and saved");
} catch (err) {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/course-offline-failed.png` }).catch(() => {});
  throw err;
} finally {
  await close();
}
