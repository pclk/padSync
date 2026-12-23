// A signed-in phone drives decisions on the Mac. Both pages use the local Worker's room.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, until } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("cards", { base: BASE });
  const notebook = "remote-" + Date.now();
  const deck = room.base + "/cards?notebook=" + notebook;
  const { mac, ipad: phone, close } = await room.devices({ phone: true });
  const screen = mac.page;
  const pad = phone.page;
  const button = (page, name) => page.getByRole("button", { name, exact: true });

  const post = (urlPath, body, bearer) => room.api(urlPath, {
    method: "POST",
    bearer,
    body: JSON.stringify(body),
  });

  /** The review log on the Mac: each rating, and "undo" where one was taken back. */
  const reviewEvents = () => screen.evaluate(async (notebookId) => {
    const db = await new Promise((resolve) => {
      const req = indexedDB.open("padsync");
      req.onsuccess = () => resolve(req.result);
    });
    const req = db.transaction("events").objectStore("events").index("notebookId").getAll(notebookId);
    const rows = await new Promise((resolve) => { req.onsuccess = () => resolve(req.result); });
    db.close();
    return rows.filter((row) => row.type.startsWith("card_review")).sort((a, b) => a.t - b.t).map((row) => row.data.rating ?? "undo");
  }, notebook);
  try {
    const { token } = await post("/api/tokens", { name: "Card remote check" });
    const { thread } = await post("/api/chat/threads", { notebookId: "cards:" + notebook, agent: "antigravity", title: notebook });
    const { turn } = await post("/api/chat/threads/" + thread.id + "/turns", { question: "Propose cards", files: [], uploads: [] });
    // Scoped to this run's notebook: a job left queued by an earlier run stays queued and unclaimed.
    const { job } = await post("/api/bridge/claim", { agents: ["antigravity"], features: ["chat"], notebookId: "cards:" + notebook }, token);
    assert.equal(job?.id, turn.jobId);
    const cards = ["Dismiss me", "First question", "Second question"].map((front) => ({ front, back: "Visible answer" }));
    await post("/api/bridge/jobs/" + job.id, { status: "done", output: "Three proposals.", files: [{ path: "cards.json", mime: "application/json", text: JSON.stringify({ cards }) }] }, token);

    await Promise.all([screen.goto(deck), pad.goto(room.base + "/cards")]);
    await button(pad, "Menu").click();
    await button(pad, "Phone as remote").click();
    await screen.getByText("Phone remote connected").first().waitFor();
    const touch = await phone.ctx.newCDPSession(pad);
    const card = pad.getByTestId("remote-card");
    // A finger dragged across the phone's card in steps, as a real swipe arrives.
    async function swipe(right) {
      await card.waitFor();
      const box = await card.boundingBox();
      const y = box.y + box.height / 2;
      const x0 = box.x + box.width / 2;
      const dx = right ? 1 : -1;
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
      for (let i = 1; i <= 8; i++) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + dx * i * 22, y: y + i }] });
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    async function tapCard() {
      await card.waitFor();
      const box = await card.boundingBox();
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    /** Waits until the phone's card offers `label` (a step the Mac has offered), then returns. */
    const offered = (label) => card.getByText(label).first().waitFor();

    await button(screen, "Show chat").click();
    await screen.locator("[data-chat-switcher] > button").first().click();
    await screen.getByRole("dialog", { name: "Chats" }).getByText(notebook).click();
    await screen.getByRole("link", { name: "Review AI results (1)" }).click();
    await button(screen, "Review proposals").click();
    const dialog = screen.getByRole("dialog");
    await dialog.getByText(cards[0].front, { exact: true }).waitFor();
    await card.getByText(cards[0].front).waitFor();
    await swipe(false); // Skip the first
    await dialog.getByText(cards[1].front, { exact: true }).waitFor();
    await swipe(false); // Skip the second by mistake…
    await dialog.getByText(cards[2].front, { exact: true }).waitFor();
    await button(pad, "Back").click(); // …go back to it…
    await dialog.getByText(cards[1].front, { exact: true }).waitFor();
    await swipe(true); // …and add it
    await dialog.getByText(cards[2].front, { exact: true }).waitFor();
    await swipe(true);
    await screen.getByText("2 of 3 approved.").waitFor();
    await card.getByText("Tap: Apply 2 approved").waitFor();
    await tapCard();
    await screen.getByText("Applied 2 card changes.").waitFor();
    console.log("✓ Phone swipes (and Back) chose two of three proposals, applied on the Mac");

    // The review is its own page (P-27): back to Cards, where the remote keeps working beside the chat.
    await screen.goBack();
    await screen.getByRole("tab", { name: "Review", exact: true }).click();
    const face = screen.getByTestId("review-card");
    await face.waitFor();
    assert.match(await face.getAttribute("class"), /card-stage/, "the Mac shows the card large while the phone is here");
    const size = await face.locator(".card-text").first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    assert.ok(size >= 26, `card text is ${size}px on the Mac`);
    const front = async () => (await face.locator(".card-text").first().innerText()).trim();
    /** The question both devices show, once the phone has the Mac's card. */
    async function same() {
      const hit = await until(async () => {
        const f = await front().catch(() => "");
        const txt = await card.innerText().catch(() => "");
        return f && txt.includes(f) && /Tap: Show answer/.test(txt) ? f : null;
      }, 10_000, 25);
      if (!hit) throw new Error("the phone never showed the Mac's question");
      return hit.value;
    }
    async function answer(rate) {
      await same();
      assert.doesNotMatch(await card.innerText(), /Visible answer/, "the phone never shows the answer");
      await tapCard();
      await face.getByText("Visible answer").waitFor();
      await rate();
    }
    const again = await same();
    await answer(() => swipe(false)); // Again
    await button(pad, "Undo").click();
    await face.locator(".card-text").first().getByText(again).waitFor();
    await answer(() => swipe(true)); // Good, after taking Again back
    await answer(() => swipe(true));
    await screen.getByText("All caught up").waitFor();
    await card.getByText("Nothing to review right now.").waitFor();
    const events = await reviewEvents();
    assert.deepEqual(events, [1, "undo", 3, 3]);
    console.log("✓ With the chat open, the phone revealed answers by tapping, swiped Again, undid it, then Good twice");

    await screen.getByRole("tab", { name: "To approve", exact: true }).click();
    await screen.getByRole("tab", { name: /^Approved/ }).click();
    await offered("Exclude");
    await swipe(false);
    await screen.getByRole("tab", { name: "Excluded 1" }).waitFor();
    await button(pad, "Undo").click();
    await screen.getByRole("tab", { name: "Excluded 0" }).waitFor();
    console.log("✓ Phone excluded a card in the approval queue and undid it");
  } catch (err) {
    console.error("review events:", await reviewEvents().catch((e) => e.message));
    if (process.env.SHOTS) for (const [name, page] of [["mac", screen], ["phone", pad]]) await page.screenshot({ path: `${process.env.SHOTS}/cards-failed-${name}.png` }).catch(() => {});
    throw err;
  } finally {
    await close();
    if (owns) await room.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err); process.exit(1); });
}
