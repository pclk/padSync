// The phone on its own (docs/developer/11-studying.md, "On the iPhone"): full-screen review with no Mac open, a reload
// with no network, approving, and the answers reaching the Mac; then a Mac showing Cards offered as the
// screen, and the remote falling back to the phone when there's none.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, rows, until } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("cards-phone", { base: BASE });
  const notebook = "solo-" + Date.now();
  const { mac, ipad: phone, close } = await room.devices({ phone: true });
  const screen = mac.page;
  const pad = phone.page;
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  const card = pad.getByTestId("phone-card");

  /** Cards straight into the account, as another device would have pushed them. */
  async function seed(list, offset = 0) {
    const t = Date.now();
    const changes = list.map((data, i) => ({
      id: `${notebook}-${offset + i}`, kind: "card", notebookId: notebook, parentId: "", deleted: 0,
      hlc: `${t}-${String(i).padStart(4, "0")}-seed`, data: { type: "basic", back: "", createdAt: t + i, ...data },
    }));
    await room.api("/api/sync", { method: "POST", body: JSON.stringify({ since: 0, changes, events: [] }) });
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
    const hit = await until(async () => {
      const current = await rows(screen, notebook, kind);
      return ok(current) ? current : null;
    }, 30_000, 25);
    if (!hit) throw new Error(`the Mac never had the phone's ${kind} rows`);
    return hit.value;
  }

  try {
    await seed([
      ...[1, 2, 3, 4].map((n) => ({ front: `Question ${n}`, back: `Answer ${n}` })),
      { front: "Proposed one", back: "Kept", status: "pending", concept: "C1", why: "Tests the idea." },
      { front: "Proposed two", back: "Dropped", status: "pending", concept: "C1" },
    ]);
    await pad.clock.install();
    await pad.goto(`${room.base}/cards?notebook=${notebook}`);

    // No Mac anywhere: the phone reviews straight away, nothing about a remote in the way.
    await card.getByText("Question 1", { exact: true }).waitFor();
    await button(pad, "Menu").click();
    await button(pad, "5 min").click();
    await button(pad, "Done").click();
    await review("Question 1", tap, async () => {
      // Simulate a hidden tab while reading the answer. Six minutes away must
      // neither finish the five-minute session nor inflate its summary.
      await pad.clock.fastForward(60_000);
      await pad.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await pad.clock.fastForward(6 * 60_000);
      await pad.evaluate(() => {
        delete document.visibilityState;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await pad.clock.fastForward(60_000);
      assert.match(await card.innerText(), /Answer 1/);
      await swipe(true);
    });
    await review("Question 2", tap, () => swipe(false)); // Again
    await card.getByText("Question 3", { exact: true }).waitFor();
    // A minute later question 2 is due again. It waits: the card being read keeps its place and its answer.
    await tap();
    await card.getByText("Answer 3", { exact: true }).waitFor();
    await pad.clock.fastForward(90_000);
    await pad.getByText("3 left").waitFor();
    assert.match(await card.innerText(), /Answer 3/, "the card on screen stays when another comes due");
    // Undo shows the card it takes back.
    await button(pad, "Undo").click();
    await review("Question 2", tap, () => swipe(true));
    await card.getByText("Question 3", { exact: true }).waitFor();
    assert.equal(await pad.getByText("Use as remote").count(), 0);
    const shown = await pad.evaluate(() => [...document.querySelectorAll("button")].filter((b) => !b.closest(".sr-only") && /^(Show answer|Again|Hard|Good|Easy)/.test(b.textContent.trim())).length);
    assert.equal(shown, 0, "no answer buttons on screen: only gestures");
    assert.ok(await pad.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
    console.log("✓ The phone reviewed on its own by gesture: tap, swipe Good, Again taken back, Good");

    // On the train: no network, the page reloaded. The session carries on and answers are kept.
    await room.offlineReady(pad);
    await phone.ctx.setOffline(true);
    await pad.reload();
    await pad.getByText("Offline. Answers are saved on this phone").waitFor();
    await review("Question 3", tap, () => swipe(true));
    await phone.ctx.setOffline(false);
    await review("Question 4", tap, () => swipe(true));
    await pad.getByText("All caught up").waitFor();
    await pad.getByText("4 cards in 2 min", { exact: true }).waitFor();
    console.log("✓ Offline, the reloaded page kept reviewing; the session summary counts all four");

    await button(pad, "Approve 2 waiting").click();
    await card.getByText("Proposed one").waitFor();
    await card.getByText("Why this card").waitFor();
    // A proposal that sorts first arrives from another device while the phone is reading.
    await seed([{ front: "New proposal", back: "Later", status: "pending", concept: "C0" }], 6);
    await pad.getByText("3 waiting", { exact: true }).waitFor();
    assert.match(await card.innerText(), /Proposed one/);
    await swipe(true);
    await card.getByText("New proposal").waitFor();
    await button(pad, "Undo").click();
    await card.getByText("Proposed one").waitFor();
    await swipe(true);
    await card.getByText("New proposal").waitFor();
    await swipe(false);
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

    await screen.goto(`${room.base}/cards?notebook=${notebook}`);
    await macRows("cardstate", (rs) => rs.length >= 4);
    const decided = await macRows("card", (rs) => rs.filter((r) => r.data.status === "excluded").length === 2);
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
    if (owns) await room.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err); process.exit(1); });
}
