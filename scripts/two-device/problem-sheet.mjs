// FT-035: a tutorial sheet and its solutions imported as a writable scratchpad on the Mac: the
// pairing preview, a page per question with its solution hidden, Reveal showing it over the page
// without moving the ink, and the iPad seeing the same pages.
//   npm run build && npm run serve:devices, then: node scripts/two-device/problem-sheet.mjs
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, rows, until, wait } from "./devices.mjs";
import { pdf } from "./pdf-fixture.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("problem-sheet", { base: BASE });
  const failures = [];
  const check = (ok, what, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`); if (!ok) failures.push(what); };
  const work = mkdtempSync(path.join(os.tmpdir(), "padsync-sheet-"));

  const { mac, ipad, close } = await room.devices();
  try {
    // Pure-JS PDF fixtures (no extra Chromium pages launched just to print PDFs).
    const writePdf = (name, lines) => {
      const file = path.join(work, name);
      writeFileSync(file, pdf(lines));
      return file;
    };
    const sheet = writePdf("Tutorial 5.pdf", ["CS1231S Tutorial 5", "Q1. Show that congruence modulo 3 is an equivalence relation on the integers.", "Q2. List every partition of the set {1, 2, 3}.", "Q3. Is the relation x <= y on the reals an equivalence relation? Explain."]);
    const answers = writePdf("Tutorial 5 solutions.pdf", ["Solutions", "Q2. There are five partitions of the set.", "Q1. Reflexive since 3 divides 0; symmetric; transitive by adding."]);

    await mac.page.goto(`${room.base}/`, { waitUntil: "load" });
    // An empty library shows the import panel inline; otherwise it's behind Import.
    const sheetButton = mac.page.getByRole("button", { name: "Import as problem sheet…" });
    // The Library loads first: wait for either before choosing (an empty one has no Import button).
    const importButton = mac.page.getByRole("button", { name: "Import", exact: true });
    await until(async () => (await sheetButton.isVisible().catch(() => false)) || (await importButton.isVisible().catch(() => false)), 20_000);
    // Until the first sync lands, a library with notebooks looks empty for a moment, and its inline
    // panel goes away mid-click on a busy machine (as in importFile).
    await until(async () => (await importButton.isVisible().catch(() => false)) || (await mac.page.locator('[data-sync-view="synced"], [data-sync-view="local-only"]').count()) > 0, 20_000);
    if (!(await importButton.isVisible().catch(() => false))) await wait(200);
    if (!(await sheetButton.isVisible().catch(() => false))) await importButton.click();
    await sheetButton.click();
    await mac.page.setInputFiles('input[aria-label="Question sheet PDF"]', sheet);
    await until(() => mac.page.locator("[data-pair]").count().then((n) => n === 3), 20_000);
    await mac.page.setInputFiles('input[aria-label="Solutions PDF"]', answers);
    await until(() => mac.page.locator('[data-matched-by="label"]').count().then((n) => n === 2), 20_000);
    const pairs = await mac.page.locator("[data-pair]").evaluateAll((els) => els.map((e) => `${e.dataset.pair}:${e.dataset.matchedBy}`));
    check(pairs.join(",") === "1:label,2:label,3:none", "the preview pairs Q1 and Q2 out of order and leaves Q3 without", pairs.join(","));
    check((await mac.page.locator("[data-sheet-summary]").innerText()).includes("1 without a solution"), "it says which has none");
    await mac.page.getByRole("button", { name: "Create scratchpad" }).click();
    await until(() => mac.page.url().includes("/notebook?id="), 30_000);
    const notebook = new URL(mac.page.url()).searchParams.get("id");
    await until(() => mac.page.$("[data-solution-reveal]"), 20_000);

    const sections = (await rows(mac.page, notebook, "section")).sort((a, b) => a.data.order - b.data.order);
    check(sections.map((s) => s.data.title).join(",") === "Q1,Q2,Q3", "a page per question", sections.map((s) => s.data.title).join(","));
    check(sections.every((s) => s.data.kind === "problem" && s.data.blocks.some((b) => b.type === "space")), "each with room to work");
    check(sections[0].data.solution.includes("Reflexive") && sections[2].data.solution === "", "solutions kept apart, none for Q3", JSON.stringify(sections.map((s) => s.data.solution)));

    const page1 = mac.page.locator(`[data-section-id="${sections[0].id}"]`);
    check(!(await page1.innerText()).includes("Reflexive"), "the solution is hidden at first");
    // Write on Q1, then reveal: nothing moves.
    const surface = page1.locator(".ink-surface");
    const box = await surface.boundingBox();
    await mac.page.mouse.move(box.x + 120, box.y + 260);
    await mac.page.mouse.down();
    await mac.page.mouse.move(box.x + 300, box.y + 300, { steps: 8 });
    await mac.page.mouse.up();
    await until(async () => (await rows(mac.page, notebook, "stroke")).length === 1, 10_000);
    const before = await page1.boundingBox();
    const stroke = (await rows(mac.page, notebook, "stroke"))[0];
    await page1.getByRole("button", { name: "Reveal solution" }).click();
    await until(() => page1.getByRole("region", { name: "Solution" }).isVisible(), 5_000);
    check((await page1.getByRole("region", { name: "Solution" }).innerText()).includes("Reflexive"), "Reveal shows Q1's solution");
    const after = await page1.boundingBox();
    const strokes = await rows(mac.page, notebook, "stroke");
    check(before.height === after.height && before.y === after.y && strokes.length === 1 && JSON.stringify(strokes[0].data.pts) === JSON.stringify(stroke.data.pts), "revealing moves neither the page nor its ink, and draws nothing");
    check(await mac.page.locator(`[data-section-id="${sections[2].id}"]`).getByText("No solution paired").isVisible(), "Q3 says no solution is paired");

    await ipad.page.goto(`${room.base}/notebook?id=${notebook}`, { waitUntil: "load" });
    check(!!(await until(() => ipad.page.locator("[data-solution-reveal]").count().then((n) => n === 3), 30_000)), "the iPad has the three pages, each with its Reveal");
  } finally {
    await close();
    if (owns) await room.close();
    rmSync(work, { recursive: true, force: true });
  }
  if (failures.length) throw new Error(`${failures.length} failed: ${failures.join("; ")}`);
  console.log("\nAll passed");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err.message ?? err); process.exit(1); });
}
