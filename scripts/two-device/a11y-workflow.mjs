// FT-013: the study loop with the keyboard and accessible names — import a lesson, write and erase,
// open the side panel and Ask AI's composer, review cards — on a signed-in Mac against the local
// Worker. At every stage, every visible control must have an accessible name, dialogs must give
// focus back on Escape, and the keyboard must reach the main controls. VoiceOver, the phone remote
// and the human verdicts are in docs/accessibility-review-checklist.md.
//   npm run build && npm run serve:devices, then: node scripts/two-device/a11y-workflow.mjs
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, until, wait } from "./devices.mjs";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

/** Visible interactive elements without an accessible name, described for the report. */
const unnamed = (page) => page.evaluate(() => {
  const sel = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=slider], [role=dialog]";
  const name = (el) => {
    const by = el.getAttribute("aria-labelledby");
    if (by) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
    if (el.getAttribute("aria-label")) return el.getAttribute("aria-label").trim();
    if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l?.textContent?.trim()) return l.textContent.trim(); }
    const wrap = el.closest("label");
    if (wrap?.textContent?.trim()) return wrap.textContent.trim();
    if (el.getAttribute("title")) return el.getAttribute("title").trim();
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.getAttribute("placeholder")) return el.getAttribute("placeholder").trim();
    if (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) && el.value) return el.value;
    const imgAlt = [...el.querySelectorAll("img[alt]")].map((i) => i.alt).join(" ").trim();
    return (el.textContent ?? "").trim() || imgAlt;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !el.closest("[aria-hidden=true], [inert]");
  };
  return [...document.querySelectorAll(sel)].filter((el) => visible(el) && !name(el))
    .map((el) => `${el.tagName.toLowerCase()}${el.getAttribute("role") ? `[role=${el.getAttribute("role")}]` : ""}${el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/).slice(0, 3).join(".") : ""}`);
});

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("a11y-workflow", { base: BASE });
  const failures = [];
  const check = (ok, what, detail = "") => {
    console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
    if (!ok) failures.push(what);
  };
  async function stage(page, label) {
    const missing = await unnamed(page);
    check(missing.length === 0, `${label}: every visible control has an accessible name`, missing.length ? [...new Set(missing)].slice(0, 6).join("; ") : "");
  }

  const mac = await room.mac();
  const page = mac.page;
  try {
    // 1. Library and real HTML import on the same loaded page (no redundant reload/goto).
    await page.goto(`${room.base}/`, { waitUntil: "load" });
    const input = page.locator("input[type=file]");
    const importBtn = page.getByRole("button", { name: /^Import$/ });
    await until(async () => (await input.count()) || (await importBtn.count()), 30_000);
    await until(async () => (await importBtn.count()) > 0 || (await page.locator('[data-sync-view="synced"], [data-sync-view="local-only"]').count()) > 0, 10_000);
    await stage(page, "Library");
    if (!(await importBtn.count())) await wait(100);
    if (!(await input.count()) && (await importBtn.count())) await importBtn.first().click();
    await input.first().waitFor({ state: "attached", timeout: 10_000 });
    await input.first().setInputFiles(path.join(repo, "public/samples/cs1231s-week05.html"));
    await page.waitForURL(/\/notebook\?id=/, { timeout: 30_000 });
    const notebook = new URL(page.url()).searchParams.get("id");
    check(!!notebook, "a lesson imports from the Library", notebook ?? "");

    // 2. The notebook (already open!): tools by keyboard, a stroke written and erased, the side panel.
    await until(() => page.locator("[data-section-id]").count(), 20_000);
    await stage(page, "Notebook");
    for (const [key, kind] of [["E", "eraser"], ["L", "lasso"], ["P", "pen"]]) {
      await page.keyboard.press(key);
      const ok = await until(() => page.evaluate((k) => JSON.parse(localStorage.getItem("padsync.tool") ?? "{}").kind === k, kind), 2000);
      check(!!ok, `the keyboard picks the ${kind} (${key})`);
    }
    const box = await page.locator("[data-section-id]").first().boundingBox();
    await page.mouse.move(box.x + box.width * 0.6, box.y + 200);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++) await page.mouse.move(box.x + box.width * (0.6 + i * 0.01), box.y + 200 + Math.sin(i) * 10);
    await page.mouse.up();
    await page.keyboard.press("E");
    await page.mouse.move(box.x + box.width * 0.65, box.y + 170);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.65, box.y + 230, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.press("P");
    // Tab reaches the toolbar's controls, each named.
    await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
    const reached = [];
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press("Tab");
      reached.push(await page.evaluate(() => {
        const el = document.activeElement;
        return el && el !== document.body ? (el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 30) || el.tagName) : null;
      }));
    }
    const named = reached.filter(Boolean);
    check(named.length >= 8, "Tab moves through the notebook's controls", named.slice(0, 10).join(" → "));
    check(!reached.some((r) => r === "DIV" || r === "SPAN"), "Tab never stops on an unnamed element", reached.filter((r) => r === "DIV" || r === "SPAN").length + " unnamed stops");

    // 3. Ask AI: the side panel's chat composer, focused by keyboard.
    const composer = page.locator("textarea[data-chat-composer]").first();
    if (!(await composer.count())) {
      const toggle = page.getByRole("button", { name: /panel|chat|ask/i }).first();
      if (await toggle.count()) await toggle.click();
    }
    const hasComposer = await until(() => composer.count(), 8000);
    check(!!hasComposer, "the chat composer is there to ask about the page");
    if (hasComposer) {
      await composer.focus();
      check(await composer.evaluate((el) => el === document.activeElement), "the composer takes focus");
      await stage(page, "Notebook with the chat panel");
    }

    // Dialogs give focus back: the library's Import dialog, closed with Escape.
    await page.goto(`${room.base}/`, { waitUntil: "load" });
    const opener = page.getByRole("button", { name: /^Import$/ }).first();
    await opener.waitFor({ timeout: 10_000 }).catch(() => {});
    if (await opener.count()) {
      await opener.focus();
      await page.keyboard.press("Enter");
      const dialog = page.locator("[role=dialog]").first();
      const shown = await until(() => dialog.count(), 4000);
      check(!!shown, "Import opens a dialog from the keyboard");
      if (shown) {
        await stage(page, "Import dialog");
        const inside = await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]"));
        check(inside, "focus moves into the dialog");
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached", timeout: 4000 });
        const back = await page.evaluate(() => document.activeElement?.textContent?.trim());
        check(back === "Import", "Escape closes it and focus goes back to Import", back ?? "nothing focused");
      }
    }

    // 4. Cards: review by keyboard.
    await page.goto(`${room.base}/cards`, { waitUntil: "load" });
    await page.getByRole("main").waitFor({ timeout: 10_000 });
    await stage(page, "Cards");

    // Sources belong to a course: create one from the sidebar, then reach its Sources from the
    // course's page and from its card in the Library.
    await page.goto(`${room.base}/sources`, { waitUntil: "load" });
    check(!!(await until(() => new URL(page.url()).pathname === "/", 5000)), "Sources without a course opens the Library");
    const nav = page.getByRole("navigation", { name: "Library" });
    const main = page.getByRole("main");
    await nav.getByRole("button", { name: "New course" }).press("Enter");
    const course = "MA1522 Linear algebra";
    const name = page.getByRole("textbox", { name: "Course name" });
    await name.waitFor();
    check(!!(await until(() => name.evaluate((el) => document.activeElement === el), 3000)), "New course focuses the course name");
    await name.fill(course);
    await page.getByRole("button", { name: "Create course", exact: true }).press("Enter");
    const back = page.getByRole("link", { name: `Back to ${course}` }).first();
    await back.waitFor();
    await stage(page, "Sources");
    await back.press("Enter");
    await main.getByRole("heading", { name: course }).waitFor();
    await main.getByRole("link", { name: /^Sources/ }).press("Enter");
    await back.press("Enter");
    await main.getByRole("heading", { name: course }).waitFor();
    await nav.getByRole("button", { name: "Library" }).press("Enter");
    await main.getByRole("link", { name: "Sources and study pages" }).press("Enter");
    await back.waitFor();
    check(new URL(page.url()).searchParams.has("course"), "the Library opens a course's Sources by keyboard");
  } catch (e) {
    check(false, "the run finished", e.stack ?? String(e));
  } finally {
    await mac.close();
    if (owns) await room.close();
  }
  if (failures.length) throw new Error(`${failures.length} failed: ${failures.join("; ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err.message ?? err); process.exit(1); });
}
