// The phone on its own (docs/developer/11-studying.md, "On the iPhone"): full-screen review with no Mac open, a reload
// with no network, approving, and the answers reaching the Mac; then a Mac showing Cards offered as the
// screen, and the remote falling back to the phone when there's none.
import assert from "node:assert/strict";
import { BASE, devices, offlineReady, sessionToken } from "./devices.mjs";

const notebook = "solo-" + Date.now();
const { mac, ipad: phone, close } = await devices({ phone: true });
const screen = mac.page;
const pad = phone.page;
const button = (page, name) => page.getByRole("button", { name, exact: true });
const card = pad.getByTestId("phone-card");

/** Cards straight into the account, as another device would have pushed them. */
async function seed(list) {
  const t = Date.now();
  const changes = list.map((data, i) => ({
    id: `${notebook}-${i}`, kind: "card", notebookId: notebook, parentId: "", deleted: 0,
    hlc: `${t}-${String(i).padStart(4, "0")}-seed`, data: { type: "basic", back: "", createdAt: t + i, ...data },
  }));
  const res = await fetch(BASE + "/api/sync", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "padsync_session=" + sessionToken() },
    body: JSON.stringify({ since: 0, changes, events: [] }),
  });
  assert.ok(res.ok, "seed " + res.status);
}

const touch = await phone.ctx.newCDPSession(pad);
async function swipe(right) {
  await card.waitFor();
  const box = await card.boundingBox();
  const y = box.y + box.height / 2;
  const x0 = box.x + box.width / 2;
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
  for (let i = 1; i <= 8; i++) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + (right ? 1 : -1) * i * 22, y: y + i }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
/** A finger held still on the card. */
async function hold() {
  await card.waitFor();
  const box = await card.boundingBox();
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 3 }] });
  await pad.waitForTimeout(800);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
async function tap() {
  await card.waitFor();
  const box = await card.boundingBox();
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 3 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
/** The phone shows question `q`; reveal it with `reveal`, check its answer, then grade with `rate`. */
async function review(q, reveal, rate) {
  await card.getByText(q, { exact: true }).waitFor();
  assert.doesNotMatch(await card.innerText(), /Answer/, "the answer waits for a tap");
  await reveal();
  await card.getByText(q.replace("Question", "Answer"), { exact: true }).waitFor();
  await rate();
}
/** The Mac's rows of a kind in this notebook (polled until `ok`, as they arrive by sync). */
async function macRows(kind, ok) {
  for (let i = 0; i < 60; i++) {
    const rows = await screen.evaluate(async ([nb, k]) => {
      const db = await new Promise((resolve) => { const q = indexedDB.open("padsync"); q.onsuccess = () => resolve(q.result); });
      const q = db.transaction("entities").objectStore("entities").index("kind").getAll(k);
      const all = await new Promise((resolve) => { q.onsuccess = () => resolve(q.result); });
      db.close();
      return all.filter((r) => r.notebookId === nb);
    }, [notebook, kind]).catch(() => []);
    if (ok(rows)) return rows;
    await screen.waitForTimeout(500);
  }
  throw new Error(`the Mac never had the phone's ${kind} rows`);
}

try {
  await seed([
    ...[1, 2, 3, 4].map((n) => ({ front: `Question ${n}`, back: `Answer ${n}` })),
    { front: "Proposed one", back: "Kept", status: "pending", concept: "C1", why: "Tests the idea." },
    { front: "Proposed two", back: "Dropped", status: "pending", concept: "C1" },
  ]);
  await pad.goto(`${BASE}/cards?notebook=${notebook}`);

  // No Mac anywhere: the phone reviews straight away, nothing about a remote in the way.
  await review("Question 1", tap, () => swipe(true));
  await review("Question 2", tap, () => swipe(false)); // Again
  await card.getByText("Question 3", { exact: true }).waitFor();
  await button(pad, "Undo").click();
  await review("Question 2", tap, () => swipe(true));
  await card.getByText("Question 3", { exact: true }).waitFor();
  assert.equal(await pad.getByText("Use as remote").count(), 0);
  const shown = await pad.evaluate(() => [...document.querySelectorAll("button")].filter((b) => !b.closest(".sr-only") && /^(Show answer|Again|Hard|Good|Easy)/.test(b.textContent.trim())).length);
  assert.equal(shown, 0, "no answer buttons on screen: only gestures");
  assert.ok(await pad.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
  console.log("✓ The phone reviewed on its own by gesture: tap, swipe Good, Again taken back, Good");

  // On the train: no network, the page reloaded. The session carries on and answers are kept.
  await offlineReady(pad);
  await phone.ctx.setOffline(true);
  await pad.reload();
  await pad.getByText("Offline. Answers are saved on this phone").waitFor();
  await review("Question 3", tap, () => swipe(true));
  await phone.ctx.setOffline(false);
  await review("Question 4", tap, () => swipe(true));
  await pad.getByText("All caught up").waitFor();
  await pad.getByText("4 cards in").waitFor();
  console.log("✓ Offline, the reloaded page kept reviewing; the session summary counts all four");

  await button(pad, "Approve 2 waiting").click();
  await card.getByText("Proposed one").waitFor();
  await card.getByText("Why this card").waitFor();
  await swipe(true);
  await card.getByText("Proposed two").waitFor();
  await hold();
  await button(pad, "Something is broken").click();
  await pad.getByText("Nothing waiting").waitFor();
  await pad.getByText("1 change request").waitFor();
  await button(pad, "Undo").click();
  await card.getByText("Proposed two").waitFor();
  await swipe(false);
  await pad.getByText("Nothing waiting").waitFor();
  console.log("✓ The phone approved one card, asked for a change, took it back and excluded it");

  await screen.goto(`${BASE}/cards?notebook=${notebook}`);
  await macRows("cardstate", (rows) => rows.length >= 4);
  const decided = await macRows("card", (rows) => rows.some((r) => r.data.status === "excluded"));
  assert.deepEqual(decided.filter((r) => r.data.front.startsWith("Proposed")).map((r) => r.data.status).sort(), ["approved", "excluded"]);
  console.log("✓ The Mac got the phone's answers and decisions, including the offline one");

  // The Mac shows Cards now: the phone offers to be its remote, and goes back to itself after.
  await button(pad, "Use as remote").click();
  await pad.getByText("Mac connected").waitFor();
  await screen.getByText("Phone remote connected").first().waitFor();
  await button(pad, "Done").click();
  await pad.getByText("Nothing waiting").waitFor();
  await screen.goto("about:blank");
  await button(pad, "Menu").click();
  await button(pad, "Phone as remote").click();
  await button(pad, "Review on this phone").click();
  await pad.getByText("Nothing waiting").waitFor();
  console.log("✓ A Mac showing Cards was offered as the screen; with none, the remote led back to the phone");
} catch (err) {
  if (process.env.SHOTS) for (const [name, page] of [["mac", screen], ["phone", pad]]) await page.screenshot({ path: `${process.env.SHOTS}/cards-phone-failed-${name}.png` }).catch(() => {});
  throw err;
} finally {
  await close();
}
