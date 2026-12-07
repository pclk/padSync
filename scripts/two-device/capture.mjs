// FT-033: a photo and a voice note from the phone, made offline, land once in the section the iPad
// was on when they were made — though the iPad turned the page before the phone came back online.
//   npm run build && npm run serve:devices, then: node scripts/two-device/capture.mjs
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASE, devices, importFile, rows, until, wait } from "./devices.mjs";

const failures = [];
const check = (ok, what, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`); if (!ok) failures.push(what); };
const work = mkdtempSync(path.join(os.tmpdir(), "padsync-capture-"));
const file = path.join(work, "capture.html");
writeFileSync(file, `<!doctype html><html><head><title>Capture check</title><meta name="padsync-doc" content="check/capture-${Date.now()}"></head><body>${Array.from({ length: 4 }, (_, i) => `<section data-concept="K${i + 1}"><h2>Board ${i + 1}</h2>${"<p>Lorem ipsum dolor sit amet. </p>".repeat(30)}</section>`).join("")}</body></html>`);
// A small whiteboard-ish PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC", "base64");
writeFileSync(path.join(work, "board.png"), png);

const { mac, ipad, phone, close } = await devices({ withPhone: true });
try {
  const notebook = await importFile(mac.page, file);
  await ipad.page.goto(`${BASE}/notebook?id=${notebook}`, { waitUntil: "load" });
  await until(() => ipad.page.$("[data-section-slot]"), 20_000);
  // The editor opens at its saved reading place once its pages are measured, which can land after
  // the first slot appears and undo an earlier scroll. Let it settle first.
  await wait(2000);
  await ipad.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[1].scrollIntoView());
  const sections = (await rows(mac.page, notebook, "section")).sort((a, b) => a.data.order - b.data.order);
  const first = sections[1].id, later = sections[3].id;

  await phone.page.goto(`${BASE}/`, { waitUntil: "load" });
  await phone.page.locator("[data-open-capture]").click();
  const suggested = await until(async () => (await phone.page.locator("[data-capture-target]").getAttribute("data-capture-target")) === first, 20_000);
  check(!!suggested, "the phone offers the page the iPad is on", await phone.page.locator("[data-capture-target]").innerText());

  // Offline, a photo and a voice note.
  await phone.ctx.setOffline(true);
  await phone.page.setInputFiles('input[aria-label="Whiteboard photo"]', path.join(work, "board.png"));
  await until(() => phone.page.getByText(/Photo saved for/).count(), 10_000);
  await phone.page.evaluate(() => {
    // A fake microphone, as Chromium's flags would give.
    const ctx = new AudioContext(); const osc = ctx.createOscillator(); const dest = ctx.createMediaStreamDestination(); osc.connect(dest); osc.start();
    navigator.mediaDevices.getUserMedia = async () => dest.stream;
  });
  await phone.page.getByRole("button", { name: "Record a voice note" }).click();
  await wait(1500);
  await phone.page.getByRole("button", { name: /Stop and save/ }).click();
  await until(() => phone.page.getByText(/Voice note saved for/).count(), 10_000);

  // The iPad moves on; then the phone comes back online.
  await ipad.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[3].scrollIntoView());
  await wait(2500);
  await phone.ctx.setOffline(false);
  await phone.page.evaluate(() => window.dispatchEvent(new Event("online")));
  const landed = await until(async () => {
    const imgs = (await rows(ipad.page, notebook, "image")).filter((r) => r.id.startsWith("capture-") && !r.deleted);
    const notes = (await rows(ipad.page, notebook, "textbox")).filter((r) => r.id.startsWith("capture-") && !r.deleted);
    return imgs.length && notes.length ? { imgs, notes } : null;
  }, 40_000);
  check(!!landed, "both reach the iPad once the phone is back online", landed ? `${landed.ms} ms` : "not after 40 s");
  if (landed) {
    const { imgs, notes } = landed.value;
    check(imgs.length === 1 && notes.length === 1, "exactly one photo and one voice note", `${imgs.length} + ${notes.length}`);
    check([...imgs, ...notes].every((r) => r.parentId === first), "in the page chosen when they were made, not the page the iPad is on now");
    check(![...imgs, ...notes].some((r) => r.parentId === later), "nothing on the iPad's new page");
    await wait(4000);
    const again = (await rows(ipad.page, notebook, "image")).filter((r) => r.id.startsWith("capture-")).length + (await rows(ipad.page, notebook, "textbox")).filter((r) => r.id.startsWith("capture-")).length;
    check(again === 2, "still exactly two after further syncs", String(again));
  }
} catch (e) {
  check(false, "the run finished", e.stack ?? String(e));
} finally {
  await close();
}
if (failures.length) { console.log(`\n${failures.length} failed`); process.exitCode = 1; }
