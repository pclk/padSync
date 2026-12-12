// FT-021: switching devices mid-session. The iPad (web) studies a notebook; the Mac's Library offers
// to resume it and opens it at the iPad's page. Then a session whose lecture this Mac can't reach and
// whose chat was deleted: the rest is restored and the notice names what wasn't.
//   npm run build && npm run serve:devices, then: node scripts/two-device/resume.mjs
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASE, devices, importFile, sectionOnScreen, until, wait } from "./devices.mjs";

const failures = [];
const check = (ok, what, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`); if (!ok) failures.push(what); };
const work = mkdtempSync(path.join(os.tmpdir(), "padsync-resume-"));
const file = path.join(work, "resume.html");
writeFileSync(file, `<!doctype html><html><head><title>Resume check</title><meta name="padsync-doc" content="check/resume-${Date.now()}"></head><body>${Array.from({ length: 8 }, (_, i) => `<section data-concept="R${i + 1}"><h2>Topic ${i + 1}</h2>${"<p>Lorem ipsum dolor sit amet. </p>".repeat(30)}</section>`).join("")}</body></html>`);

const { mac, ipad, close } = await devices();
try {
  const id = await importFile(mac.page, file);
  await ipad.page.goto(`${BASE}/notebook?id=${id}`, { waitUntil: "load" });
  await until(() => ipad.page.$("[data-section-slot]"), 20_000);
  await ipad.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[5].scrollIntoView());
  await wait(4000); // the iPad's session row is written and synced
  await mac.page.goto(`${BASE}/`, { waitUntil: "load" });
  const banner = await until(() => mac.page.locator("[data-resume-session]").count(), 20_000);
  check(!!banner, "the Mac's Library offers to continue the iPad's session", banner ? await mac.page.locator("[data-resume-session]").innerText() : "no banner");
  await mac.page.locator("[data-resume-session]").getByRole("button", { name: "Resume", exact: true }).click();
  await mac.page.waitForURL(new RegExp(`notebook\\?id=${id}`), { timeout: 15_000 });
  const at = await until(async () => (await sectionOnScreen(mac.page)) === 5, 15_000);
  check(!!at, "Resume opens the notebook at the iPad's page", `section ${await sectionOnScreen(mac.page)}`);

  // A session this Mac can only partly restore: a lecture it can't reach, a chat that's gone.
  const sectionId = await mac.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[2].getAttribute("data-section-slot"));
  await mac.page.goto(`${BASE}/`, { waitUntil: "load" });
  await mac.page.evaluate(([nb, sid]) => new Promise((ok) => {
    const r = indexedDB.open("padsync");
    r.onsuccess = () => {
      const tx = r.result.transaction("entities", "readwrite");
      tx.objectStore("entities").put({ id: "session-other-ipad", kind: "presence", notebookId: nb, parentId: "", hlc: `${Date.now() + 60000}-0000-other`, deleted: 0, dirty: 0,
        data: { device: "other-ipad", deviceKind: "session", sourceDeviceKind: "ipad", notebookId: nb, sectionId: sid, offsetY: 0, chatThreadId: "chat_000000000000000000000000", lecture: { module: "CS1231S", id: "l05", t: 612, title: "Lecture 5" }, at: Date.now() + 60000 } });
      tx.oncomplete = () => { r.result.close(); ok(); };
    };
  }), [id, sectionId]);
  await mac.page.reload({ waitUntil: "load" });
  await until(() => mac.page.locator("[data-resume-session]").count(), 15_000);
  await mac.page.locator("[data-resume-session]").getByRole("button", { name: "Resume", exact: true }).click();
  await mac.page.waitForURL(new RegExp(`notebook\\?id=${id}`), { timeout: 15_000 });
  const partial = await until(async () => (await sectionOnScreen(mac.page)) === 2, 15_000);
  check(!!partial, "with a missing lecture and chat, the notebook still opens at the session's page");
  const notice = await until(() => mac.page.getByText(/isn't reachable from this device/).count(), 10_000);
  check((await sectionOnScreen(mac.page)) === 2, "an older iPad position cannot pull the Mac away after Resume");
  check(!!notice, "a notice names the lecture and chat that couldn't be restored", notice ? await mac.page.getByText(/isn't reachable/).first().innerText() : "no notice");
  // A new iPad movement should still take over without toggling Follow off and on.
  await ipad.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[4].scrollIntoView());
  const followed = await until(async () => (await sectionOnScreen(mac.page)) === 4, 15_000);
  check(!!followed, "the Mac follows the next iPad movement after Resume");
} catch (e) {
  check(false, "the run finished", e.stack ?? String(e));
} finally {
  await close();
}
if (failures.length) { console.log(`\n${failures.length} failed`); process.exitCode = 1; }
