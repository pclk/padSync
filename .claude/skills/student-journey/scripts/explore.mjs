import { join } from "node:path";
import { BASE, createRoom, seedNotebook } from "../../../../scripts/two-device/devices.mjs";
import { browserLane } from "../../../../scripts/host-lock.mjs";
import { read } from "../../quality-report/scripts/collect.mjs";
import { save } from "../../quality-report/scripts/history.mjs";

if (!process.env.BASE || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(BASE)) throw Error("Requires with-worker");
const dir = process.argv[2],
  trace = [];
const release = await browserLane({ base: BASE });
try {
  const room = await createRoom("journey");
  try {
    const { key } = read(join(dir, "journey.json"));
    const { id } = await seedNotebook(room, {
      id: key === "multitask" ? "journey-vectors" : undefined,
      title: "Week 3 · Vectors",
      sections: Array.from({ length: 5 }, (_, i) => ({
        title: "Question " + (i + 1),
        minHeight: 900,
        body: "<h2>Vectors</h2><p>Draw two vectors with sum (" + (i + 1) + ", 2).</p>",
      })),
      extraChanges: [
        {
          id: "card1",
          kind: "card",
          notebookId: key === "multitask" ? "journey-vectors" : "deck1",
          parentId: "",
          deleted: 0,
          data: {
            type: "basic",
            front: "What is a vector?",
            back: "An object with magnitude and direction",
            createdAt: Date.now(),
          },
        },
      ],
    });
    if (key === "switch")
      await seedNotebook(room, {
        title: "Week 4 · Matrices",
        sections: Array.from({ length: 3 }, (_, i) => ({
          title: "Matrix " + (i + 1),
          minHeight: 900,
          body: "<h2>Matrices</h2><p>Multiply A and B.</p>",
        })),
      });
    const { mac, ipad, phone } = await room.devices({ withPhone: true });
    const clients = { mac, ipad, phone };
    for (const [device, { page }] of Object.entries(clients)) {
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === BASE ? route.continue() : route.abort(),
      );
      await page.goto(device === "phone" ? BASE + "/cards" : BASE + "/notebook?id=" + id, { waitUntil: "load" });
      await page
        .locator(device === "phone" ? "button:visible" : "[data-section-id]:visible")
        .first()
        .waitFor({ state: "visible" });
    }
    const steps = read(join(dir, "steps.json"));
    if (!Array.isArray(steps) || steps.length > 30) throw Error("Expected up to 30 actions");
    const snapshot = async (device) => {
      const { page } = clients[device];
      const shot = "explore-" + trace.length + "-" + device + ".png";
      await page.screenshot({ path: join(dir, shot), animations: "disabled" });
      return { device, shot, screen: (await page.locator("body").ariaSnapshot()).slice(0, 6000) };
    };
    for (const device of Object.keys(clients)) trace.push(await snapshot(device));
    for (const s of steps) {
      const { page, ctx } = clients[s.device];
      page.setDefaultTimeout(6000);
      try {
        switch (s.action) {
          case "click":
            await page.getByRole(s.role, { name: s.name, exact: true }).click();
            break;
          case "key":
            await page.keyboard.press(s.key);
            break;
          case "fill":
            await page.getByRole("textbox", { name: s.name, exact: true }).fill(s.text);
            break;
          case "scroll":
            await page.mouse.move(320, 420);
            await page.mouse.wheel(0, s.dy);
            break;
          case "drag":
            await page.mouse.move(...s.from);
            await page.mouse.down();
            await page.mouse.move(...s.to, { steps: 20 });
            await page.mouse.up();
            break;
          case "offline":
            await ctx.setOffline(s.enabled);
            break;
          case "reload":
            await page.reload({ waitUntil: "load" });
            break;
          case "expect":
            await page.getByText(s.text, { exact: true }).first().waitFor({ state: "visible" });
            break;
          case "inspect":
            break;
          default:
            throw Error("Unknown action");
        }
      } catch (e) {
        trace.push({ step: s, error: e.message, ...(await snapshot(s.device)) });
        throw e;
      }
      trace.push({ step: s, ...(await snapshot(s.device)) });
    }
    console.log(JSON.stringify({ ok: true, key, steps: steps.length }));
  } finally {
    save(join(dir, "trace.json"), trace);
    await room.close();
  }
} finally {
  release();
}
