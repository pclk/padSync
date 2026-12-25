// Additional browser states outside the standard tour. The private Worker is disposable.
import { join } from "node:path";
import { browserLane } from "../../../../scripts/host-lock.mjs";
import { BASE, createRoom, seedNotebook } from "../../../../scripts/two-device/devices.mjs";
import { save } from "../../quality-report/scripts/history.mjs";

if (!process.env.BASE || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(BASE)) throw Error("Requires with-worker");
const dir = process.argv[2],
  issues = [];
const release = await browserLane({ base: BASE });
try {
  const room = await createRoom("quality-ux");
  try {
    const { page } = await room.mac();
    for (const state of ["empty", "populated"]) {
      if (state === "populated")
        await seedNotebook(room, {
          title: "Week 3 · A very long notebook title about vectors, matrices, transformations and worked examples",
          sections: [{ title: "Vectors", body: "<p>Draw a vector.</p>" }],
        });
      for (const width of [390, 820, 1440])
        for (const theme of ["light", "dark"]) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 780 });
          await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
          await page.goto(BASE, { waitUntil: "load" });
          await page.evaluate((t) => localStorage.setItem("padsync.theme", JSON.stringify(t)), theme);
          await page.reload({ waitUntil: "load" });
          await page
            .locator(state === "empty" ? "button:visible" : "text=Week 3 · A very long notebook")
            .filter({visible:true})
            .first()
            .waitFor({ state: "visible" });
          await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
          const file = [state, width, theme].join("-") + ".png";
          const overflow = await page.evaluate(async () => {
            await document.fonts.ready;
            return document.documentElement.scrollWidth - window.innerWidth;
          });
          if (overflow > 1) issues.push({ file, overflow });
          await page.screenshot({ path: join(dir, file), animations: "disabled" });
        }
    }
  } finally {
    await room.close();
  }
  save(join(dir, "overflow.json"), issues);
  console.log(JSON.stringify({ ok: true, issues }));
} finally {
  release();
}
