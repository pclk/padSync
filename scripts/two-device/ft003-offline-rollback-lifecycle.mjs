// FT-003: connectivity and lifecycle disruptions on the native iPad, with the Mac beside it, each
// behind its own fault proxy against a room of their own:
//   1. offline: 106 strokes and a setting change, backgrounded, terminated and relaunched offline;
//      all still waiting in SQLite and on disk; back online, every one reaches the Worker and the Mac.
//   2. the iPad's socket dropped mid-session: the Mac's edit still arrives, the iPad's still leave.
//   3. the room restored to an earlier copy behind both devices: the Mac's next edit reaches the
//      iPad, the iPad's pending edit isn't lost, and the three stores agree.
//   4. signed out with the socket open: the socket closes, nothing of the account goes either way
//      until signed in again, then sync resumes.
// A physical lock/unlock and network handoff check is in README.md (it can't be simulated).
//   node scripts/two-device/ft003-offline-rollback-lifecycle.mjs   (npm run build done; see README.md)
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checker, harness, macDraw, readIndexedDb, readWorker, until, wait } from "./native-harness.mjs";

const line = (i) => Array.from({ length: 6 }, (_, k) => [40 + k * 14 + (i % 20) * 30, 60 + Math.floor(i / 20) * 40 + (k % 2) * 6]);

export async function run(h, { check } = checker()) {
  const ledger = [];
  const note = (action, extra = {}) => ledger.push({ at: Date.now(), action, ...extra });

  async function macShows(notebook, sectionId) {
    const page = h.mac.page;
    if (!page.url().includes(notebook)) await page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
    await page.evaluate((id) => document.querySelector(`[data-section-slot="${id}"]`)?.scrollIntoView({ block: "center" }), sectionId);
    await until(() => page.locator(`[data-section-id="${sectionId}"]`).count(), 15_000);
    await wait(300);
  }
  async function macStroke(notebook, sectionId, y) {
    await macShows(notebook, sectionId);
    const before = new Set((await readIndexedDb(h.mac.page, notebook)).map((r) => r.id));
    await macDraw(h.mac.page, sectionId, { y });
    return (await until(async () => (await readIndexedDb(h.mac.page, notebook)).find((r) => r.kind === "stroke" && !before.has(r.id)), 15_000))?.value;
  }
  const prefs = async () => (await (await fetch(`${h.macBase}/api/prefs`, { headers: { cookie: `padsync_session=${h.session}`, "cache-control": "no-store" } })).json()).prefs?.["device.ipad"] ?? {};

  try {
    const { id: notebook, sectionIds } = await h.ipad.action("createNotebook", { title: "FT-003", sections: 3 });
    const [s1, s2, s3] = sectionIds;
    await h.ipad.action("openNotebook", { id: notebook });
    await h.ipad.action("syncNow");

    // --- 1. Offline edits through background, terminate and relaunch --------------------------------
    console.log("\n1. Offline edits through suspension and relaunch");
    h.ipadProxy.setOffline(true);
    note("ipad offline");
    const batch = await h.ipad.action("drawStrokes", {
      sectionId: s1,
      strokes: Array.from({ length: 106 }, (_, i) => ({ points: line(i), width: 2 })),
    });
    const ids = batch.ids ?? [];
    await h.ipad.action("setSectionSpan", { value: "above" });
    note("106 strokes and a setting, offline", { strokes: ids.length });
    await h.ipad.action("background");
    const keptBeforeKill = (await h.ipad.rows(notebook)).filter((r) => ids.includes(r.id));
    check(keptBeforeKill.length === 106 && keptBeforeKill.every((r) => r.dirty), "all 106 offline strokes are persisted dirty in SQLite before terminate", `${keptBeforeKill.length} kept`);
    h.ipad.terminate();
    note("terminated while offline");
    await h.ipad.relaunch();
    const kept = (await h.ipad.rows(notebook)).filter((r) => ids.includes(r.id));
    check(kept.length === 106 && kept.every((r) => r.dirty), "after relaunching offline, all 106 strokes are still in SQLite waiting to sync", `${kept.length} kept, ${kept.filter((r) => r.dirty).length} dirty`);
    const settings = await h.ipad.action("settings");
    check(settings.sectionSpan === "above" && settings.pending.includes("padsync.sectionSpan"), "the offline setting change survived the relaunch, still waiting", JSON.stringify(settings));
    const onWorkerOffline = (await readWorker(h.macBase, h.session, notebook)).filter((r) => ids.includes(r.id)).length;
    check(onWorkerOffline === 0, "nothing reached the Worker while the iPad was offline", `${onWorkerOffline} rows`);

    h.ipadProxy.setOffline(false);
    note("ipad online");
    await h.ipad.action("openNotebook", { id: notebook });
    const drained = await until(async () => (await readWorker(h.macBase, h.session, notebook)).filter((r) => ids.includes(r.id)).length === 106, 60_000);
    check(!!drained, "back online, every one of the 106 strokes reaches the Worker", drained ? `${drained.ms} ms` : "not after 60 s");
    await macShows(notebook, s1);
    const onMac = await until(async () => (await readIndexedDb(h.mac.page, notebook)).filter((r) => ids.includes(r.id)).length === 106, 30_000);
    check(!!onMac, "…and the Mac", onMac ? `${onMac.ms} ms` : "not after 30 s");
    const clean = await until(async () => (await h.ipad.rows(notebook)).filter((r) => ids.includes(r.id) && r.dirty).length === 0, 20_000);
    check(!!clean, "the iPad marks them all synced");
    let span = await until(async () => /above/.test((await prefs())["padsync.sectionSpan"]?.v ?? ""), 8_000);
    if (!span) {
      await h.ipad.action("flushSettings");
      span = await until(async () => /above/.test((await prefs())["padsync.sectionSpan"]?.v ?? ""), 8_000);
    }
    check(!!span, "the setting reaches the server once online", JSON.stringify((await prefs())["padsync.sectionSpan"] ?? null));

    // --- 2. Socket dropped mid-session --------------------------------------------------------------
    console.log("\n2. The iPad's socket dropped mid-session");
    h.ipadProxy.dropSocket();
    note("ipad socket dropped");
    const fromIpad = await h.ipad.action("drawStroke", { sectionId: s2, points: line(3), width: 2 });
    const fromMac = await macStroke(notebook, s2, 0.6);
    const ipadGot = await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === fromMac?.id), 30_000);
    check(!!ipadGot, "the Mac's edit reaches the iPad after its socket dropped", ipadGot ? `${ipadGot.ms} ms` : "not after 30 s");
    const macGot = await until(async () => (await readIndexedDb(h.mac.page, notebook)).some((r) => r.id === fromIpad.id), 30_000);
    check(!!macGot, "the iPad's edit made after the drop reaches the Mac", macGot ? `${macGot.ms} ms` : "not after 30 s");
    const reopened = await until(() => h.ipadProxy.openSockets() > 0, 30_000);
    check(!!reopened, "the iPad's socket comes back", reopened ? `${reopened.ms} ms` : "no socket after 30 s");

    // --- 3. Room restored to an earlier copy behind both devices ------------------------------------
    console.log("\n3. Room restored behind live clients");
    // In landscape the third page can be outside the editor's mounted range.
    // Move there before taking the snapshot so the next strokes land on a visible canvas.
    await h.ipad.action("scrollToSection", { sectionId: s3 });
    const converged = await h.converge(notebook, 30_000);
    check(converged.ok, "the three stores agree before the snapshot", converged.ok ? JSON.stringify(converged.summary) : JSON.stringify(converged.firstMismatch));
    const snapshot = await h.snapshotRoom();
    const headBefore = (await readWorker(h.macBase, h.session, notebook)).length;
    note("room snapshot", { rows: headBefore });
    // Both devices move the room on past the snapshot…
    const later = await h.ipad.action("drawStroke", { sectionId: s3, points: line(5), width: 2 });
    const laterMac = await macStroke(notebook, s3, 0.4);
    await until(async () => (await readWorker(h.macBase, h.session, notebook)).some((r) => r.id === later.id) && (await h.ipad.rows(notebook)).some((r) => r.id === laterMac?.id), 30_000);
    // …then it's restored to the snapshot while they're still connected.
    await h.restoreRoom(snapshot);
    note("room restored", { rows: (await readWorker(h.macBase, h.session, notebook)).length });
    // The iPad has an edit waiting, and the Mac makes a new one.
    const pending = await h.ipad.action("drawStroke", { sectionId: s3, points: line(8), width: 2 });
    const fresh = await macStroke(notebook, s3, 0.7);
    const ipadSees = await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === fresh?.id), 40_000);
    check(!!ipadSees, "after the restore, the Mac's new edit reaches the iPad on its own", ipadSees ? `${ipadSees.ms} ms` : "not after 40 s");
    const pendingKept = await until(async () => (await readWorker(h.macBase, h.session, notebook)).some((r) => r.id === pending.id), 40_000);
    check(!!pendingKept, "the iPad's edit made after the restore reaches the room", pendingKept ? `${pendingKept.ms} ms` : "not in the room");
    const afterRestore = await h.converge(notebook, 40_000);
    check(afterRestore.ok, "the three stores agree after the restore", afterRestore.ok ? JSON.stringify(afterRestore.summary) : JSON.stringify(afterRestore.firstMismatch));
    for (const [what, id] of [["the iPad's", later.id], ["the Mac's", laterMac?.id]]) {
      const rows = await h.ipad.rows(notebook);
      check(rows.some((r) => r.id === id), `${what} edit from between the snapshot and the restore is kept`);
    }

    // --- 4. Signed out with the socket open ---------------------------------------------------------
    console.log("\n4. Sign-out with the socket open");
    await until(() => h.ipadProxy.openSockets() > 0, 20_000);
    const mark = h.ipadProxy.log.length;
    const outAt = Date.now();
    await h.ipad.action("setSession", { session: null });
    note("ipad signed out");
    const closed = await until(() => h.ipadProxy.openSockets() === 0, 5_000);
    check(!!closed && closed.ms <= 1000, "signing out closes the iPad's socket within a second", closed ? `${closed.ms} ms` : "still open");
    await h.ipad.action("drawStroke", { sectionId: s2, points: line(11), width: 2 });
    const macWhileOut = await macStroke(notebook, s2, 0.8);
    await wait(2000);
    // A sync already in flight when the session ended may still come back (its result is dropped:
    // the store's epoch moved on); one sent after it must not have happened at all.
    const exchanged = h.ipadProxy.log.slice(mark).filter((e) => (e.sync && e.status === 200 && !(e.startedAt < outAt)) || (e.ws === "up" && e.t === "sync") || (e.ws === "down" && (e.t === "rows" || e.t === "sync")));
    check(exchanged.length === 0, "nothing of the account goes either way while signed out", `${exchanged.length} exchanges: ${JSON.stringify(exchanged.slice(0, 3))}`);
    check(!(await h.ipad.rows(notebook)).some((r) => r.id === macWhileOut?.id), "the Mac's edit doesn't reach the signed-out iPad");
    await h.ipad.action("setSession", { session: h.session });
    note("ipad signed in", { outFor: Date.now() - outAt });
    const back = await until(async () => (await h.ipad.rows(notebook)).some((r) => r.id === macWhileOut?.id), 40_000);
    check(!!back, "signed in again, sync resumes", back ? `${back.ms} ms` : "not after 40 s");
    const end = await h.converge(notebook, 40_000);
    check(end.ok, "the three stores agree at the end", end.ok ? JSON.stringify(end.summary) : JSON.stringify(end.firstMismatch));
  } finally {
    const trace = path.join(h.work, "..", `ft003-trace-${Date.now()}.json`);
    writeFileSync(trace, JSON.stringify({ ledger, ipad: h.ipadProxy.log, mac: h.macProxy.log }, null, 1));
    console.log(`\ntrace: ${trace}`);
  }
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
