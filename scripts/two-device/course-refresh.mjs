// A Lesson changes while the touch browser is offline. Exercise the editor, the
// Mac's real refresh preview and the sync protocol with synthetic finished jobs.
import assert from "node:assert/strict";
import { rows, seedNotebook, until } from "./devices.mjs";

const course = "relations", code = "CS1231S";
const page = { title: "CS1231S · Week 5 Lesson", doc: "cs1231s/w05/reference", week: 5, kind: "reference", solutions: {} };
const concepts = [{ id: "C5.1", label: "Relations", week: 5 }, { id: "C5.2", label: "Partitions", week: 5 }];
const section = (i, text) => `<section data-concept="${concepts[i].id}" data-title="${concepts[i].label}"><p>${text}</p></section>`;
const revision = (jobId, html) => ({ jobId, result: {
  version: 1, step: "pages", change: "revise", course: code, pages: [{ ...page, html }],
  processed: [], failed: [], skipped: [], deferredWeeks: [], touched: [], warnings: [],
} });

async function queueRevisions(mac) {
  // Seed the review queue before opening Sources. No model or local bridge needed.
  await mac.evaluate(({ key, value }) => new Promise((resolve, reject) => {
    const open = indexedDB.open("padsync");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("meta", "readwrite");
      tx.objectStore("meta").put({ key, value });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), { key: "padsync.pipeline.refresh." + course, value: [
    revision("remove", section(0, "Revised relations")),
    revision("restore", section(1, "Restored partitions") + section(0, "Final relations")),
  ] });
}

async function gesture(pad, id, tool, offset) {
  const surface = pad.locator(`[data-section-id="${id}"] .ink-surface`);
  await surface.scrollIntoViewIfNeeded();
  await pad.keyboard.press(tool);
  const { x, y, width } = await surface.boundingBox();
  await pad.mouse.move(x + width * 0.58, y + offset);
  await pad.mouse.down();
  await pad.mouse.move(x + width * 0.78, y + offset + 20, { steps: 12 });
  await pad.mouse.up();
}

// Include the erased stroke. An extra copy, changed parent, re-stamp or different
// point sample should all fail, even if the total visible stroke count looks right.
const versions = strokes => strokes.map(({ id, parentId, hlc, deleted, data }) =>
  ({ id, parentId, hlc, deleted, pts: data.pts })).sort((a, b) => a.id.localeCompare(b.id));

export async function run(room) {
  assert.ok(room.isTestRoom);
  const { id, sectionIds: [a, b] } = await seedNotebook(room, {
    ...page, width: 0.4, folderId: course,
    sections: concepts.map(({ id: concept, label: title }, i) => ({ concept, title, body: section(i, title) })),
    extraChanges: [{ id: course, kind: "folder", notebookId: course, parentId: "", deleted: 0,
      data: { name: code, createdAt: Date.now(), course: { code, concepts } } }],
  });
  const { mac: { page: mac }, ipad: { page: pad, ctx }, close } = await room.devices();
  const strokes = client => rows(client, id, "stroke");
  const sections = client => rows(client, id, "section");
  const preview = mac.locator("[data-refresh-pending]").getByText("Preview changes");
  const apply = mac.getByRole("button", { name: "Apply changes", exact: true });
  try {
    const notebook = room.base + "/notebook?id=" + id;
    await Promise.all([mac.goto(notebook), pad.goto(notebook)]);
    for (const client of [mac, pad]) await client.locator(`[data-section-id="${a}"]`).waitFor();
    await room.offlineReady(pad);
    await gesture(pad, a, "p", 145);
    const original = (await until(async () => (await strokes(mac)).find(s => s.parentId === a && !s.deleted)))?.value;
    assert.ok(original, "the first stroke reached the Mac");
    await queueRevisions(mac);
    await mac.goto(room.base + "/sources?course=" + course + "&panel=pages");
    await preview.waitFor();

    // Reload offline to close even an already-open sync socket.
    await ctx.setOffline(true);
    await pad.reload();
    await pad.waitForFunction(() => !navigator.onLine);
    await gesture(pad, a, "e", 145);
    assert.ok(await until(async () => (await strokes(pad)).some(s => s.id === original.id && s.deleted && s.dirty)), "offline erase");
    await gesture(pad, a, "p", 210);
    await gesture(pad, b, "p", 155);
    assert.ok(await until(async () => (await strokes(pad)).filter(s => s.dirty).length === 3), "three pending edits");
    const pending = await strokes(pad);
    assert.deepEqual(pending.filter(s => !s.deleted).map(s => s.parentId).sort(), [a, b].sort());
    const expected = versions(pending);
    assert.deepEqual(versions(await strokes(mac)), versions([original]));

    await preview.click();
    await mac.locator('[data-refresh-section="delete"]').getByText("removed (nothing on it)").waitFor();
    await apply.click();
    assert.ok(await until(async () => (await sections(mac)).some(s => s.id === b && s.deleted && !s.dirty)), "empty concept removed and synced");
    const panel = mac.getByRole("complementary", { name: "Course panel" });
    await panel.getByRole("button", { name: /^Orphans/ }).click();
    await panel.getByText("Nothing here.").waitFor();
    assert.equal((await sections(pad)).find(s => s.id === b).deleted, 0);
    console.log("✓ Mac revised the Lesson and removed a concept before seeing its first stroke");

    await ctx.setOffline(false);
    await panel.getByText("Partitions", { exact: true }).waitFor();
    await panel.getByText(/1 piece of ink and text/).waitFor();
    assert.ok(await until(async () => (await sections(pad)).some(s => s.id === b && s.deleted)), "the removal reached the iPad");
    assert.deepEqual(versions(await strokes(mac)), expected);
    await panel.getByRole("button", { name: "Study pages", exact: true }).click();
    await preview.click();
    await mac.getByRole("tab", { name: "Annotations 2" }).click();
    assert.equal(await mac.locator('[data-ink-destination="stays"]').count(), 2);
    await apply.click();
    await pad.locator(`[data-section-id="${b}"]`).getByText("Restored partitions").waitFor();
    await pad.locator(`[data-section-id="${a}"]`).getByText("Final relations").waitFor();
    await panel.getByRole("button", { name: /^Orphans/ }).click();
    await panel.getByText("Nothing here.").waitFor();
    await pad.reload();
    for (const key of [b, a]) {
      const block = pad.locator(`[data-section-id="${key}"]`);
      await block.scrollIntoViewIfNeeded();
      await block.locator("canvas").first().waitFor();
    }
    for (const client of [mac, pad]) {
      assert.deepEqual((await sections(client)).sort((x, y) => x.data.order - y.data.order)
        .map(s => [s.id, s.data.html.concept, s.deleted, !!s.data.orphaned]), [[b, "C5.2", 0, false], [a, "C5.1", 0, false]]);
      assert.deepEqual(versions(await strokes(client)), expected);
    }
    const saved = await room.api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, events: [], changes: [] }) });
    assert.deepEqual(versions(saved.changes.filter(s => s.kind === "stroke" && s.notebookId === id)), expected);
    console.log("✓ Late ink appeared in the tray, both original pads returned in reverse order, and both clients and Worker agree on the erase and two strokes");
  } finally {
    await close();
  }
}
