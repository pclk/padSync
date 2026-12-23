// FT-033: a photo and a voice note from the phone, made offline, land once in the section the iPad
// was on when they were made — though the iPad turned the page before the phone came back online.
//   npm run build && npm run serve:devices, then: node scripts/two-device/capture.mjs
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, rows, seedNotebook, until, wait } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("capture", { base: BASE });
  const failures = [];
  const check = (ok, what, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`); if (!ok) failures.push(what); };
  const work = mkdtempSync(path.join(os.tmpdir(), "padsync-capture-"));
  // A small whiteboard-ish PNG.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC", "base64");
  const photoPath = path.join(work, "board.png");
  writeFileSync(photoPath, png);

  const sections = Array.from({ length: 4 }, (_, i) => ({
    concept: `K${i + 1}`,
    title: `Board ${i + 1}`,
    body: `<section data-concept="K${i + 1}"><h2>Board ${i + 1}</h2>${"<p>Lorem ipsum dolor sit amet. </p>".repeat(30)}</section>`,
  }));

  const { ipad, phone, close } = await room.devices({ withPhone: true });
  try {
    const { id: notebook, sectionIds } = await seedNotebook(room, { title: "Capture check", doc: `check/capture-${Date.now()}`, sections });
    const first = sectionIds[1], later = sectionIds[3];

    await ipad.page.goto(`${room.base}/notebook?id=${notebook}`, { waitUntil: "load" });
    await until(() => ipad.page.$("[data-section-slot]"), 20_000);
    await room.waitForWs(ipad.page, 10_000);
    // Let initial layout/saved-place measurement settle (two frames + scroll idle).
    await ipad.page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
    await ipad.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[1].scrollIntoView());
    await until(async () => (await rows(ipad.page, notebook, "presence")).some((r) => !r.deleted && !r.dirty && r.data?.sectionId === first), 10_000, 25);

    await phone.page.goto(`${room.base}/`, { waitUntil: "load" });
    await phone.page.locator("[data-open-capture]").click();
    const suggested = await until(async () => (await phone.page.locator("[data-capture-target]").getAttribute("data-capture-target")) === first, 20_000);
    check(!!suggested, "the phone offers the page the iPad is on", await phone.page.locator("[data-capture-target]").innerText());

    // Offline, a photo and a voice note.
    await phone.ctx.setOffline(true);
    await phone.page.setInputFiles('input[aria-label="Whiteboard photo"]', photoPath);
    await until(() => phone.page.getByText(/Photo saved for/).count(), 10_000);
    await phone.page.evaluate(() => {
      // A fake microphone, as Chromium's flags would give.
      const ctx = new AudioContext(); const osc = ctx.createOscillator(); const dest = ctx.createMediaStreamDestination(); osc.connect(dest); osc.start();
      navigator.mediaDevices.getUserMedia = async () => dest.stream;
    });
    await phone.page.getByRole("button", { name: "Record a voice note" }).click();
    await wait(400);
    await phone.page.getByRole("button", { name: /Stop and save/ }).click();
    await until(() => phone.page.getByText(/Voice note saved for/).count(), 10_000);

    // The iPad moves on and syncs its new presence; then the phone comes back online.
    await ipad.page.evaluate(() => document.querySelectorAll("[data-section-slot]")[3].scrollIntoView());
    await until(async () => (await rows(ipad.page, notebook, "presence")).some((r) => !r.deleted && !r.dirty && r.data?.sectionId === later), 10_000, 25);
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
      // Confirm the phone finished flushing all dirty captures, then allow a follow-up sync tick.
      await until(async () => {
        const dirtyImgs = (await rows(phone.page, notebook, "image")).filter((r) => r.id.startsWith("capture-") && r.dirty);
        const dirtyNotes = (await rows(phone.page, notebook, "textbox")).filter((r) => r.id.startsWith("capture-") && r.dirty);
        return !dirtyImgs.length && !dirtyNotes.length;
      }, 5_000, 25);
      await wait(400);
      const again = (await rows(ipad.page, notebook, "image")).filter((r) => r.id.startsWith("capture-")).length + (await rows(ipad.page, notebook, "textbox")).filter((r) => r.id.startsWith("capture-")).length;
      check(again === 2, "still exactly two after further syncs", String(again));
    }
  } catch (e) {
    check(false, "the run finished", e.stack ?? String(e));
  } finally {
    await close();
    if (owns) await room.close();
    rmSync(work, { recursive: true, force: true });
  }
  if (failures.length) throw new Error(`${failures.length} failed: ${failures.join("; ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err.message ?? err); process.exit(1); });
}
