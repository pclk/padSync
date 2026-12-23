// What only shows with two signed-in devices syncing: the Mac following the iPad, its side panel
// keeping up, and settings that must stick. Run against a local Worker (README.md):
//   node scripts/two-device/check.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, createRoom, restOnEdge, sectionOnScreen, until, wait } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("check", { base: BASE });
  const work = mkdtempSync(path.join(os.tmpdir(), "padsync-check-"));
  const shots = process.env.SHOTS ?? path.join(work, "shots");
  mkdirSync(shots, { recursive: true });
  const failures = [];
  const check = (ok, what, detail = "") => {
    console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
    if (!ok) failures.push(what);
  };

  // A study page long enough to scroll at the Mac's zoom, with a lecture link on its second section only.
  function studyPage() {
    const body = Array.from({ length: 12 }, (_, i) => {
      const paras = Array.from({ length: 5 }, (_, j) => `<p>Paragraph ${j + 1}. ${"Lorem ipsum dolor sit amet. ".repeat(12)}</p>`).join("");
      const clip = i === 1 ? `<blockquote data-watch="/watch/test/l01?t=60">Lecture 1, 1:00 · watch on the Mac</blockquote>` : "";
      return `<section data-concept="T${i + 1}" data-title="Topic ${i + 1}"><h2>Topic ${i + 1}</h2>${paras}${clip}</section>`;
    }).join("");
    const file = path.join(work, "study.html");
    writeFileSync(file, `<!doctype html><html><head><title>Two-device check</title><meta name="padsync-doc" content="check/study"></head><body>${body}</body></html>`);
    return file;
  }

  // The smallest EPUB the importer takes (src/lib/epub.ts): two chapters.
  function book() {
    const dir = path.join(work, "book");
    const put = (p, s) => (mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }), writeFileSync(path.join(dir, p), s));
    put("mimetype", "application/epub+zip");
    put("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
    put("OEBPS/content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">check</dc:identifier><dc:title>Check Book</dc:title><dc:creator>Tester</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`);
    put("OEBPS/nav.xhtml", `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="c1.xhtml">One</a></li><li><a href="c2.xhtml">Two</a></li></ol></nav></body></html>`);
    for (const n of [1, 2]) put(`OEBPS/c${n}.xhtml`, `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter ${n}</h1>${"<p>Some prose to read.</p>".repeat(20)}</body></html>`);
    const file = path.join(work, "book.epub");
    execFileSync("zip", ["-X0q", file, "mimetype"], { cwd: dir });
    execFileSync("zip", ["-Xrq", file, "META-INF", "OEBPS"], { cwd: dir });
    return file;
  }

  const { mac, ipad, close } = await room.devices();
  const tabs = () => mac.page.$$eval("[role=tab]", (els) => els.map((e) => e.textContent.trim().toLowerCase()));
  // By slot: the editor mounts only the sections near the screen, but every section has a slot.
  const ipadTo = (i) => ipad.page.evaluate((idx) => document.querySelectorAll("[data-section-slot]")[idx].scrollIntoView(), i);
  try {
    const id = await room.importFile(mac.page, studyPage());
    await Promise.all([
      ipad.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" }),
      mac.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" }),
    ]);
    await Promise.all([
      until(() => ipad.page.$("[data-section-id]"), 20_000),
      until(() => mac.page.$("[data-section-id]"), 20_000),
    ]);
    await Promise.all([room.waitForWs(ipad.page, 10_000), room.waitForWs(mac.page, 10_000)]);

    const route = mac.page.getByRole("link", { name: /Notebook connection: Server/ });
    check(!!await until(() => route.isVisible(), 6_000) && await route.getAttribute("href") === "/settings#performance",
      "the web notebook shows its server connection and links to Performance");

    // Only the page and the chat show: the bar and tools wait past the window's edges for the pointer.
    const bars = () => mac.page.evaluate(() => {
      const box = (s) => { const e = document.querySelector(s), r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), opacity: Number(getComputedStyle(e).opacity) }; };
      return { bar: box('header[aria-label="Notebook"]'), tools: box('[aria-label="Drawing tools"]'), panel: box(".side-panel") };
    });
    await mac.page.mouse.move(400, 500);
    const away = await until(async () => { const b = await bars(); return b.bar.bottom <= 6 && !b.bar.opacity && b.tools.right <= 6 && !b.tools.opacity && b.panel.top === 0; }, 3_000);
    check(!!away, "nothing covers the top or left of the Mac's page", JSON.stringify(await bars()));
    await mac.page.screenshot({ path: path.join(shots, "quiet.png") });
    await restOnEdge(mac.page, "left");
    const tools = await bars();
    check(tools.tools.left === 0 && tools.tools.opacity === 1 && !tools.bar.opacity, "resting on the left edge brings the tools", JSON.stringify(tools));
    await restOnEdge(mac.page);
    const bar = await bars();
    check(bar.bar.top === 0 && bar.bar.opacity === 1, "resting on the top edge brings the bar", JSON.stringify(bar));
    await mac.page.screenshot({ path: path.join(shots, "bar.png") });
    await mac.page.mouse.move(400, 500);

    // The chat sends what the iPad shows until told otherwise.
    const chip = mac.page.getByRole("button", { name: /^Send with your message:/ });
    await mac.page.getByRole("tab", { name: /chat/i }).click();
    check(!!await until(async () => /iPad screen/.test(await chip.getAttribute("aria-label") ?? ""), 6_000), "the Mac's chat starts with the iPad's screen", await chip.getAttribute("aria-label"));

    // 1. The Mac's page follows the iPad while you use the Mac's side panel.
    for (const target of [5, 9, 3]) {
      await mac.page.getByRole("tab", { name: /contents/i }).click();
      await mac.page.getByRole("tab", { name: /chat/i }).click();
      await ipadTo(target);
      const got = await until(async () => (await sectionOnScreen(mac.page)) === target, 6_000);
      check(!!got, `Mac page follows the iPad to section ${target} while the side panel is used`, got ? `${got.ms} ms` : `stayed on ${await sectionOnScreen(mac.page)}`);
    }

    // 2. A click on the Mac's page pauses its page, but the side panel keeps following the iPad.
    await mac.page.mouse.click(400, 500);
    const paused = await sectionOnScreen(mac.page);
    await ipadTo(1);
    const lecture = await until(async () => (await tabs()).includes("lecture"), 6_000);
    check(!!lecture, "side panel shows the iPad's page (Lecture tab for its lecture link) while the Mac's page is paused", lecture ? `${lecture.ms} ms` : String(await tabs()));
    check((await sectionOnScreen(mac.page)) === paused, "a click on the Mac's page pauses its page");
    if (lecture) await mac.page.getByRole("tab", { name: /lecture/i }).click();
    await mac.page.screenshot({ path: path.join(shots, "lecture.png") });

    // 3. The Lecture tab (and its player) stays when the iPad moves to a page without links.
    await ipadTo(6);
    await until(async () => (await sectionOnScreen(ipad.page)) === 6, 3_000);
    await until(async () => (await sectionOnScreen(mac.page)) === 6, 4_000);
    check((await tabs()).includes("lecture"), "Lecture tab stays when the iPad moves on", String(await tabs()));

    // Browse while chat remains open. The outline and Back must not switch the chat tab.
    const button = (name) => mac.page.getByRole("button", { name, exact: true });
    await mac.page.getByRole("tab", { name: /chat/i }).click();
    await restOnEdge(mac.page);
    await mac.page.getByRole("button", { name: /Pause following/ }).click();
    let prevY = -1;
    await until(async () => {
      const y = await mac.page.evaluate(() => scrollY);
      const settled = Math.abs(y - prevY) < 0.5;
      prevY = y;
      return settled;
    }, 2_000, 80);
    const original = await mac.page.evaluate(() => scrollY);
    await mac.page.screenshot({ path: path.join(shots, "notebook.png") });
    await mac.page.getByRole("button", { name: /^Page [0-9]+ of [0-9]+$/ }).click();
    const pageSearch = mac.page.getByRole("searchbox", { name: "Page number or title" });
    await pageSearch.fill("9");
    await pageSearch.press("Enter");
    check(!!await until(async () => await sectionOnScreen(mac.page) === 8, 3000), "jump by page number without leaving chat");
    await button("Return to last position").click();
    const returned = await until(async () => Math.abs(await mac.page.evaluate(() => scrollY) - original) < 3, 3000);
    check(!!returned, "Return restores the same line", returned ? "" : `${await mac.page.evaluate(() => scrollY)} vs ${original}`);
    check(await mac.page.getByRole("tab", { name: /chat/i }).getAttribute("aria-selected") === "true", "chat remains selected after page navigation");
    // The header still fits a narrow window, and short pages keep the selected
    // number when several of them fit above the usual scroll tracking point.
    for (const width of [390, 768, 1024]) {
      await mac.page.setViewportSize({ width, height: 1200 });
      const fits = await mac.page.evaluate(() => {
        const header = document.querySelector('header[aria-label="Notebook"]');
        const picker = header.querySelector('[aria-haspopup="dialog"]').parentElement.getBoundingClientRect();
        const actions = header.querySelector(".notebook-actions").getBoundingClientRect();
        return picker.right <= actions.left && actions.right <= innerWidth;
      });
      check(fits, `Page picker and notebook actions fit at ${width}px`);
    }
    await mac.page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
    await restOnEdge(mac.page);
    await mac.page.getByTitle("Zoom and fit width").click();
    const smaller = button("Zoom out");
    for (let i = 0; i < 10 && await smaller.isEnabled(); i++) await smaller.click();
    await mac.page.keyboard.press("Escape");
    await mac.page.getByRole("button", { name: /^Page [0-9]+ of [0-9]+$/ }).click();
    await pageSearch.fill("7");
    await pageSearch.press("Enter");
    await button("Previous page").click();
    await button("Previous page").click();
    await until(() => button("Page 5 of 12").isVisible(), 2_000);
    check(await button("Page 5 of 12").isVisible(), "stepping back twice works at minimum zoom");
    await mac.page.setViewportSize({ width: 1512, height: 945 });
    await restOnEdge(mac.page);
    await button("Resume following").click();

    // 4. The reading companion switch turns off and stays off past the reading dwell timer
    //    (accelerated via test hook so the same dwell timer runs in 300 ms instead of 8 s).
    const setFastDwell = () => {
      localStorage.setItem("padsync.testHooks", "1");
      localStorage.setItem("padsync.testReadDwellMs", "300");
    };
    await mac.page.evaluate(setFastDwell);
    await ipad.page.evaluate(setFastDwell);
    const bookId = await room.importFile(mac.page, book());
    await ipad.page.goto(`${room.base}/notebook?id=${bookId}`, { waitUntil: "load" });
    await until(() => ipad.page.$("[data-section-id]"), 15_000);
    const sw = mac.page.getByRole("switch", { name: "Reading companion" });
    await sw.waitFor({ timeout: 15_000 });
    await sw.click();
    await wait(700);
    check(!(await sw.isChecked()), "reading companion switch turns off and stays off");
    await mac.page.screenshot({ path: path.join(shots, "book.png") });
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
