// FT-042: a course deck on a new phone. The account already holds a PDF notebook with a long ink
// history and a deck with a card due, one scheduled later and one new. A phone signs in for the
// first time: its notebooks and cards come before any ink (the snapshot's cards-first pass); it
// never asks for a lecture PDF; offline and reloaded it still lists the due, coming-up and new
// cards and reviews the due one; back online, the Mac gets that review.
import assert from "node:assert/strict";
import { BASE, devices, offlineReady, sessionToken } from "./devices.mjs";

const t = Date.now();
const deck = `deck-${t}`, lecture = `lecture-${t}`, DAY = 86_400_000;
const { mac, ipad: phone, close } = await devices({ phone: true });
const screen = mac.page, pad = phone.page;
const button = (page, name) => page.getByRole("button", { name, exact: true });
const card = pad.getByTestId("phone-card");

const stamp = (i) => `${t}-${String(i).padStart(4, "0")}-seed`;
async function push(changes) {
  const res = await fetch(BASE + "/api/sync", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "padsync_session=" + sessionToken() },
    body: JSON.stringify({ since: 0, changes, events: [] }),
  });
  assert.ok(res.ok, "push " + res.status);
}

const pdfs = [], snapshots = [];
pad.on("request", (r) => {
  const u = new URL(r.url());
  if (u.pathname.startsWith("/api/pdfs")) pdfs.push(u.pathname + u.search);
  if (u.pathname === "/api/sync/snapshot") snapshots.push(u.search);
});

try {
  // A lecture notebook drawn on its PDF, with a long history of ink, pushed before the deck.
  const ink = Array.from({ length: 400 }, (_, i) => ({
    id: `${lecture}-ink-${i}`, kind: "stroke", notebookId: lecture, parentId: `${lecture}-s1`, deleted: 0, hlc: stamp(10 + i),
    data: { tool: "pen", color: "#111", size: 2, t0: t, input: "pen", device: "seed", pts: Array.from({ length: 300 }, (_, k) => k % 6 === 5 ? k : 100 + k) },
  }));
  await push([
    { id: lecture, kind: "notebook", notebookId: lecture, parentId: "", deleted: 0, hlc: stamp(1), data: { title: "Lecture 4", createdAt: t } },
    { id: `${lecture}-s1`, kind: "section", notebookId: lecture, parentId: "", deleted: 0, hlc: stamp(2), data: { order: 0, blocks: [], template: "plain", createdAt: t, minHeight: 800, pdf: { documentId: `doc-${t}`, name: "lecture4.pdf", page: 1, height: 800 } } },
    ...ink,
  ]);
  const cardRow = (id, front, i) => ({ id, kind: "card", notebookId: deck, parentId: "", deleted: 0, hlc: stamp(1000 + i), data: { type: "basic", front, back: front.replace("Question", "Answer"), createdAt: t + i } });
  const stateRow = (cardId, due, i) => ({ id: `${cardId}:0`, kind: "cardstate", notebookId: deck, parentId: cardId, deleted: 0, hlc: stamp(1100 + i), data: { due, lastAt: t - 3 * DAY, firstAt: t - 6 * DAY, reps: 2, lapses: 0, fsrs: {} } });
  await push([
    { id: deck, kind: "notebook", notebookId: deck, parentId: "", deleted: 0, hlc: stamp(999), data: { title: "Course deck", createdAt: t } },
    cardRow(`${deck}-due`, "Question due", 0), cardRow(`${deck}-later`, "Question later", 1), cardRow(`${deck}-new`, "Question new", 2),
    stateRow(`${deck}-due`, t - DAY, 0), stateRow(`${deck}-later`, t + 10 * DAY, 1),
  ]);

  // The phone's first sign-in: notebooks and cards before the ink.
  await pad.goto(`${BASE}/cards?notebook=${deck}`);
  await card.getByText("Question due", { exact: true }).waitFor({ timeout: 30_000 });
  assert.match(snapshots[0] ?? "", /kinds=folder%2Cnotebook%2Ccard%2Ccardstate/, `first snapshot: ${snapshots[0]}`);
  console.log(`✓ The new phone took its notebooks and cards first (${snapshots.length} snapshot requests), and shows the due card`);

  // Offline, reloaded: still every card, by group.
  await offlineReady(pad);
  await phone.ctx.setOffline(true);
  await pad.reload();
  await pad.getByText("Offline. Answers are saved on this phone").waitFor();
  await card.getByText("Question due", { exact: true }).waitFor();
  await button(pad, "Menu").click();
  await pad.getByRole("tab", { name: "Browse" }).click();
  const filter = pad.locator("[data-due-filter]");
  await filter.waitFor();
  const labels = await filter.getByRole("radio").allInnerTexts();
  assert.deepEqual(labels.map((l) => l.trim()), ["All 3", "Due 1", "Coming up 1", "New 1"]);
  await filter.getByRole("radio", { name: "Coming up 1" }).click();
  await pad.getByText("Question later").first().waitFor();
  assert.equal(await pad.getByText("Question due").count(), 0, "only the coming-up card listed");
  await filter.getByRole("radio", { name: "Due 1" }).click();
  await pad.getByText("Question due").first().waitFor();
  console.log("✓ Offline and reloaded, the phone lists the due, coming-up and new cards apart");

  // Review the due card offline.
  await pad.getByRole("tab", { name: "Review" }).click();
  await card.getByText("Question due", { exact: true }).waitFor();
  const box = await card.boundingBox();
  const touch = await phone.ctx.newCDPSession(pad);
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 3 };
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await card.getByText("Answer due", { exact: true }).waitFor();
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
  for (let i = 1; i <= 8; i++) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x + i * 22, y: at.y + i }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await card.getByText("Question due", { exact: true }).waitFor({ state: "detached" });
  console.log("✓ The phone reviewed the due card offline");

  // Back online: the review reaches the Mac.
  await phone.ctx.setOffline(false);
  await screen.goto(`${BASE}/cards?notebook=${deck}`);
  // The review's time on the Mac's copy of the state: the phone answered after `t`.
  let reviewedAt = 0;
  for (let i = 0; i < 60 && reviewedAt <= t; i++) {
    reviewedAt = await screen.evaluate(async (id) => {
      const db = await new Promise((ok) => { const q = indexedDB.open("padsync"); q.onsuccess = () => ok(q.result); });
      const row = await new Promise((ok) => { const q = db.transaction("entities").objectStore("entities").get(id); q.onsuccess = () => ok(q.result); });
      db.close();
      return row?.data?.lastAt ?? 0;
    }, `${deck}-due:0`).catch(() => 0);
    if (reviewedAt <= t) await screen.waitForTimeout(500);
  }
  const onPhone = await pad.evaluate(async (nb) => {
    const db = await new Promise((ok) => { const q = indexedDB.open("padsync"); q.onsuccess = () => ok(q.result); });
    const rows = await new Promise((ok) => { const q = db.transaction("entities").objectStore("entities").index("kind").getAll("cardstate"); q.onsuccess = () => ok(q.result); });
    db.close();
    return rows.filter((r) => r.notebookId === nb).map((r) => ({ id: r.id, lastAt: r.data.lastAt, dirty: r.dirty }));
  }, deck);
  assert.ok(reviewedAt > t, `the Mac has the phone's review (phone: ${JSON.stringify(onPhone)})`);
  console.log("✓ Back online, the Mac has the phone's offline review");

  assert.deepEqual(pdfs, [], `the phone asked for lecture PDFs: ${pdfs.join(", ")}`);
  console.log("✓ The phone never asked for a lecture PDF");
} catch (err) {
  if (process.env.SHOTS) for (const [name, page] of [["mac", screen], ["phone", pad]]) await page.screenshot({ path: `${process.env.SHOTS}/cards-phone-deck-failed-${name}.png` }).catch(() => {});
  throw err;
} finally {
  await close();
}
