// Sub-agent cards across devices (docs/developer/09-chat-and-voice.md): a lead's cards show on the Mac and the iPad,
// a stop on the iPad reaches the Mac's bridge, and the result reaches both. The bridge is played
// here with a device token (its harness itself: tests/bridge-harness.test.ts). Against a local
// Worker (README.md):
//   node scripts/two-device/subagents.mjs
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, seedNotebook, until, wait } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("subagents", { base: BASE });
  const work = mkdtempSync(path.join(os.tmpdir(), "padsync-subagents-"));
  const shots = process.env.SHOTS ?? path.join(work, "shots");
  mkdirSync(shots, { recursive: true });
  const failures = [];
  const check = (ok, what, detail = "") => {
    console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
    if (!ok) failures.push(what);
  };

  /** The API as the signed-in student, or as the Mac's bridge with `bearer`. */
  const api = (method, url, body, bearer) => room.api(url, {
    method,
    bearer,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const card = (id, o = {}) => ({ id, title: `Check part ${id.slice(1)}`, agent: "codex", account: "codex_personal", model: "gpt-check", effort: "high", status: "running", createdAt: Date.now(), startedAt: Date.now(), ...o });
  const cardOn = (page, id) => page.$eval(`[data-subtask="${id}"]`, (e) => e.getAttribute("data-status")).catch(() => null);

  const { mac, ipad, close } = await room.devices();
  try {
    const [{ token: bridge }, { id }] = await Promise.all([
      api("POST", "/api/tokens", { name: "Sub-agent check bridge" }),
      seedNotebook(room, {
        title: "Sub-agent check",
        sections: [{ title: "One", body: `<h2>One</h2><p>${"Some notes. ".repeat(40)}</p>` }],
      }),
    ]);
    const studyPrefs = { library: true, python: true, verify: true, autoRoute: true, warm: false };
    const previous = (await api("GET", "/api/prefs")).prefs["ai.subagents"] ?? null;
    await api("PUT", "/api/prefs", { key: "ai.subagents", value: studyPrefs });
    const { thread } = await api("POST", "/api/chat/threads", { notebookId: id, agent: "claude", title: "Sub-agent check" });
    const { turn } = await api("POST", `/api/chat/threads/${thread.id}/turns`, { question: "Is the proof right?", files: [], uploads: [] });
    // Claim only this run's notebook, leaving any older ones be.
    const { job } = await api("POST", "/api/bridge/claim", { agents: ["claude", "codex", "antigravity"], features: ["chat"], notebookId: id }, bridge);
    check(job?.id === turn.jobId && job.kind === "chat" && "subagents" in job, "the bridge's claim of a chat turn carries the sub-agent setting");

    check(Object.entries(studyPrefs).every(([key, value]) => job?.subagents?.pref?.[key] === value), "the claimed job carries the study tool switches");
    await api("PUT", "/api/prefs", { key: "ai.subagents", value: previous });

    // Open iPad first so its presence points at this notebook before the Mac opens it.
    for (const d of [ipad, mac]) {
      await d.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" });
      await until(() => d.page.$("[data-section-id]"), 20_000);
      const tab = d.page.getByRole("tab", { name: /^chat$/i });
      if (!(await until(async () => (await tab.count()) > 0, 3_000))) await d.page.getByRole("button", { name: "Toggle side panel" }).click();
      await until(async () => (await tab.count()) > 0, 10_000);
      await tab.first().click();
      const switcher = d.page.locator("[data-chat-switcher] > button").first();
      const dialog = d.page.getByRole("dialog", { name: "Chats" });
      await switcher.click();
      const item = await until(async () => {
        if (!(await dialog.count())) await switcher.click();
        const el = dialog.getByText("Sub-agent check");
        return (await el.count()) ? el : null;
      }, 20_000);
      if (item) await item.value.first().click();
      if (process.env.DEBUG) await d.page.screenshot({ path: path.join(shots, `${d === mac ? "mac" : "ipad"}-open.png`) });
    }

    // 1. The lead starts two sub-agents: both devices show their cards.
    await api("POST", `/api/bridge/jobs/${job.id}/subtasks`, { subtasks: [card("t1", { progress: "Reading the proof" }), card("t2")] }, bridge);
    for (const [name, d] of [["Mac", mac], ["iPad", ipad]]) {
      const got = await until(async () => (await cardOn(d.page, "t1")) === "running" && (await cardOn(d.page, "t2")) === "running", 15_000);
      check(!!got, `the ${name} shows the running sub-agents`, got ? `${got.ms} ms` : "no cards");
    }
    await ipad.page.screenshot({ path: path.join(shots, "ipad-running.png") });

    // 2. A stop on the iPad reaches the bridge with its next card update, and both show it stopping.
    await ipad.page.getByRole("button", { name: /other models…/ }).first().click();
    await ipad.page.getByRole("button", { name: "Stop Check part 1" }).click();
    const heard = await until(async () => (await api("POST", `/api/bridge/jobs/${job.id}/subtasks`, { subtasks: [] }, bridge)).cancel?.includes("t1"), 10_000);
    check(!!heard, "a stop on the iPad reaches the Mac's bridge", heard ? `${heard.ms} ms` : "never asked");
    const stopping = await until(async () => (await mac.page.$eval('[data-subtask="t1"]', (e) => e.textContent).catch(() => "")).includes("stopping"), 10_000);
    check(!!stopping, "the Mac shows the sub-agent stopping");

    // 3. The bridge stops t1 and t2 answers; the lead replies. Both devices show the outcome.
    await api("POST", `/api/bridge/jobs/${job.id}/subtasks`, { subtasks: [card("t1", { status: "cancelled", error: "cancelled in padSync", endedAt: Date.now() }), card("t2", { status: "done", output: "The proof holds.", endedAt: Date.now() + 1000 })] }, bridge);
    await api("POST", `/api/bridge/jobs/${job.id}`, { status: "done", output: "Codex checked it: the proof holds." }, bridge);
    for (const [name, d] of [["Mac", mac], ["iPad", ipad]]) {
      const got = await until(async () => (await cardOn(d.page, "t1")) === "cancelled" && (await cardOn(d.page, "t2")) === "done", 15_000);
      check(!!got, `the ${name} shows one stopped and one done`, got ? `${got.ms} ms` : `${await cardOn(d.page, "t1")}, ${await cardOn(d.page, "t2")}`);
    }

    // 4. A background card that changes after the reply finished still reaches both.
    await wait(150);
    await api("POST", `/api/bridge/jobs/${job.id}/subtasks`, { subtasks: [card("t3", { background: true, progress: "Checking the full derivation" })] }, bridge);
    for (const [name, d] of [["Mac", mac], ["iPad", ipad]]) {
      const got = await until(async () => (await cardOn(d.page, "t3")) === "running", 15_000);
      check(!!got, `the ${name} shows a background sub-agent after the reply finished`, got ? `${got.ms} ms` : "missing");
    }
    await api("POST", `/api/bridge/jobs/${job.id}/subtasks`, { subtasks: [card("t3", { background: true, status: "done", output: "Derivation fine.", endedAt: Date.now() })] }, bridge);

    // 5. Its answer comes back to the lead as a new turn, shown as a note on both.
    await api("POST", `/api/bridge/jobs/${job.id}/followup`, { results: "# Answers\n\nt3: Derivation fine.", subtasks: ["t3"] }, bridge);
    for (const [name, d] of [["Mac", mac], ["iPad", ipad]]) {
      const got = await until(async () => (await d.page.getByText("The background sub-agent finished: its answer is attached.").count()) > 0, 15_000);
      check(!!got, `the ${name} shows the follow-up turn`, got ? `${got.ms} ms` : "missing");
    }
    // A finished study pack is delivered directly. Its citation must open on both signed-in devices.
    const pending = await api("POST", "/api/bridge/claim", { agents: ["claude", "codex", "antigravity"], features: ["chat"], notebookId: id }, bridge);
    await api("POST", `/api/bridge/jobs/${pending.job.id}`, { status: "done", output: "Follow-up complete." }, bridge);
    await api("POST", `/api/chat/threads/${thread.id}/turns`, { question: "/study forests", files: [], uploads: [] });
    const pack = (await api("POST", "/api/bridge/claim", { agents: ["claude", "codex", "antigravity"], features: ["chat"], notebookId: id }, bridge)).job;
    await api("POST", `/api/bridge/jobs/${pack.id}`, { status: "done", output: "Study task started." }, bridge);
    const results = 'Forest rule [cite:src1]\n\n```padsync-citations\n{"src1":{"kind":"excerpt","label":"notes.md","quote":"A forest has n-c edges."}}\n```';
    await api("POST", `/api/bridge/jobs/${pack.id}/followup`, { claimId: pack.claimId, studyPack: true, results, subtasks: ["t1"] }, bridge);
    for (const [name, d] of [["Mac", mac], ["iPad", ipad]]) {
      const chip = d.page.locator('button.citation-chip[data-cite-kind="excerpt"]').last();
      await chip.click({ timeout: 15000 });
      const viewer = d.page.locator('[data-citation-viewer="excerpt"]');
      await viewer.getByText("A forest has n-c edges.").waitFor({ timeout: 10000 });
      check(true, `the ${name} opens the study pack's saved excerpt`);
      await viewer.locator("[data-citation-back]").click();
    }
    await mac.page.screenshot({ path: path.join(shots, "mac-done.png") });
    await ipad.page.screenshot({ path: path.join(shots, "ipad-done.png") });

    // Send from the initial New chat (no thread ID yet), stop, then continue on the iPad.
    const message = (page) => page.getByRole("textbox", { name: "Message" });
    const send = async (page, text) => {
      await message(page).fill(text);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByRole("button", { name: "Stop the reply" }).waitFor();
    };
    const question = "How can I split (1, 2) into two vectors?";
    await mac.page.reload();
    await send(mac.page, question);
    await mac.page.getByRole("button", { name: "Stop the reply" }).click();
    await mac.page.getByText("· stopped", { exact: true }).waitFor();
    await ipad.page.reload();
    await ipad.page.locator("[data-chat-switcher] > button").first().click();
    await ipad.page.getByRole("dialog", { name: "Chats" }).getByText(question, { exact: true }).click();
    await ipad.page.getByText("· stopped", { exact: true }).waitFor();
    const followup = "Continue with a single example, please.";
    await send(ipad.page, followup);
    await mac.page.getByRole("article").filter({ hasText: followup }).waitFor();
    check(await mac.page.getByRole("article").count() === 2, "the Mac sees one continuation from the iPad");
    await mac.page.reload();
    await mac.page.getByRole("heading", { name: "Ask about this page." }).waitFor();
    check(await message(mac.page).inputValue() === "" && await mac.page.getByRole("button", { name: "Send", exact: true }).isDisabled(),
      "New chat stays blank with Send disabled after reloading the Mac");
  } finally {
    await close();
    if (owns) await room.close();
    if (!process.env.SHOTS) rmSync(work, { recursive: true, force: true });
  }
  console.log(`\nScreenshots: ${shots}`);
  if (failures.length) throw new Error(`${failures.length} failed: ${failures.join("; ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err.message ?? err); process.exit(1); });
}
