// FT-017: a card's citation opened beside it. A card quoting a lecture PDF cites its page and the
// region the quote is in; revealed, its citation opens the page beside the card with the region
// marked; Back returns to the card still revealed and not answered. A card citing a source that has
// gone shows its reference in full instead.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { BASE, createRoom } from "./devices.mjs";
import { pdf } from "./pdf-fixture.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("citations", { base: BASE });
  const t = Date.now();
  const nb = `cite-${t}`;
  const { mac, close } = await room.devices();
  const page = mac.page;
  try {
    const doc = await room.upload(pdf("Symmetric relations"), "L05 notes.pdf", nb);
    const row = (id, kind, data, n) => ({ id, kind, notebookId: nb, parentId: "", deleted: 0, hlc: `${t}-${String(n).padStart(4, "0")}-seed`, data });
    const anchor = { kind: "pdf", documentId: doc, page: 1, region: { x: 0.1, y: 0.08, w: 0.6, h: 0.06 }, label: "L05 notes.pdf, p. 1", quote: "Symmetric relations" };
    await room.api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, events: [], changes: [
      row(nb, "notebook", { title: "Relations", createdAt: t }, 1),
      row(`${nb}-s`, "section", { order: 0, blocks: [], template: "plain", createdAt: t, minHeight: 792, pdf: { documentId: doc, name: "L05 notes.pdf", page: 1, height: 792, width: 612 } }, 2),
      row(`${nb}-c1`, "card", { type: "basic", front: "When is a relation symmetric?", back: "When xRy implies yRx.", createdAt: t, source: { quote: "Symmetric relations", cite: "L05 notes.pdf, p. 1", anchor } }, 3),
      row(`${nb}-c2`, "card", { type: "basic", front: "Which source is gone?", back: "This one.", createdAt: t + 1, source: { quote: "A removed slide", cite: "Old slides, slide 3", anchor: { kind: "slide", sourceId: `gone-${t}`, course: "MA1521", path: "Old/slides.pdf", slide: 3, label: "Old slides, slide 3", quote: "A removed slide" } } }, 4),
      row(`gone-${t}`, "source", { name: "slides.pdf", path: "Old/slides.pdf", class: "readable", origin: "folder", fingerprint: "x", size: 1, modifiedAt: t, state: "deleted", addedAt: t, seenAt: t }, 5),
    ] }) });

    // The notebook once (this device keeps its PDF), then the cards.
    await page.goto(`${room.base}/notebook?id=${nb}`);
    await page.waitForFunction(() => { const img = document.querySelector("[data-pdf-background] img"), canvas = document.querySelector("[data-pdf-background] canvas"); return (!!img && img.naturalWidth > 0) || (!!canvas && canvas.width > 0); }, null, { timeout: 30_000 });
    await page.goto(`${room.base}/cards?notebook=${nb}`);
    await page.getByText("When is a relation symmetric?").first().waitFor({ timeout: 30_000 });
    await page.keyboard.press("Space");
    await page.getByRole("button", { name: /^Good/ }).waitFor();
    const chip = page.locator('button.citation-chip[data-cite-kind="pdf"]');
    await chip.click();
    const viewer = page.locator('[data-citation-viewer="pdf"]');
    await viewer.waitFor();
    await page.locator('[data-citation-page="1"] canvas').waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-citation-page="1"] figcaption'), null, { timeout: 15_000 });
    const region = await page.locator("[data-citation-region]").boundingBox();
    const canvas = await page.locator('[data-citation-page="1"] canvas').boundingBox();
    assert.ok(region && canvas && region.width > canvas.width * 0.55 && region.width < canvas.width * 0.65, `region ${JSON.stringify(region)} on ${JSON.stringify(canvas)}`);
    assert.ok(await page.getByText("When xRy implies yRx.").first().isVisible(), "the card stays revealed beside it");
    console.log("✓ The card's citation opened its PDF page beside it, the quoted region marked");

    await page.locator("[data-citation-back]").click();
    await viewer.waitFor({ state: "detached" });
    assert.ok(await page.getByText("When xRy implies yRx.").first().isVisible(), "still revealed");
    assert.ok(await page.getByRole("button", { name: /^Good/ }).isVisible(), "still waiting for an answer");
    const states = await page.evaluate(async (id) => {
      const db = await new Promise((ok) => { const q = indexedDB.open("padsync"); q.onsuccess = () => ok(q.result); });
      const rs = await new Promise((ok) => { const q = db.transaction("entities").objectStore("entities").index("kind").getAll("cardstate"); q.onsuccess = () => ok(q.result); });
      db.close();
      return rs.filter((r) => r.parentId === id).length;
    }, `${nb}-c1`);
    assert.equal(states, 0, "opening the citation answered nothing");
    console.log("✓ Back returned to the card, still revealed and not answered");

    // The card whose source was removed: its reference in full, and why.
    await page.getByRole("button", { name: /^Good/ }).click();
    await page.getByText("Which source is gone?").first().waitFor();
    await page.keyboard.press("Space");
    await page.locator('button.citation-chip[data-cite-kind="slide"]').click();
    const gone = page.locator("[data-citation-unavailable]");
    await gone.waitFor();
    const text = await gone.innerText();
    assert.match(text, /Old slides, slide 3/);
    assert.match(text, /A removed slide/);
    assert.match(text, /removed from the course/);
    await page.locator("[data-citation-back]").click();
    console.log("✓ A citation whose source was removed shows its reference and why");
  } catch (err) {
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/citations-failed.png` }).catch(() => {});
    throw err;
  } finally {
    await close();
    if (owns) await room.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err); process.exit(1); });
}
