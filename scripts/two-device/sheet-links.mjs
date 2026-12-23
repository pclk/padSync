// "Work on it on its sheet" on the native iPad (plan 7.5, FT-036): a course with a Reference page
// (a padSync HTML page with a problem) and a problem sheet that has the same problem, written to the
// room as the Mac's pipeline and importer would. The Mac's bundled HTML renderer records the problem
// in the page's artifact. The iPad writes on it, finds the sheet's page by the wording and
// shows the link in the problem's corner, where the web pins it, so nothing on the page moves.
// Run with `npm run build` done:  node scripts/two-device/sheet-links.mjs
import { pathToFileURL } from "node:url";
import { checker, harness, until } from "./native-harness.mjs";

const hlc = (n) => `${Date.now() + n}-0000-macseed`;
const row = (id, kind, notebookId, parentId, data, n) => ({ id, kind, notebookId, parentId, data, hlc: hlc(n), deleted: 0 });
const question = "Show that congruence modulo 3 is an equivalence relation on the integers.";

export async function run(h, { check } = checker()) {
  const api = (p, body) => fetch(`${h.macBase}${p}`, { method: "POST", headers: { cookie: `padsync_session=${h.session}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const now = Date.now();
  const rows = [
    row("course-f", "folder", "course-f", "", { name: "CS1231S", createdAt: now, course: { code: "CS1231S" } }, 1),
    row("ref-nb", "notebook", "ref-nb", "", { title: "Week 5 Reference", createdAt: now, folderId: "course-f" }, 2),
    row("ref-s1", "section", "ref-nb", "", { order: 0, blocks: [], template: "plain", minHeight: 900, createdAt: now,
      html: { body: `<h2>Relations</h2><div class="problem" data-unit="u1"><p class="qtitle">Problem 1</p><p>${question}</p></div><p>${"Notes on relations. ".repeat(20)}</p>`, css: "" } }, 3),
    row("sheet-nb", "notebook", "sheet-nb", "", { title: "Tutorial 5", createdAt: now, folderId: "course-f" }, 4),
    row("sheet-q1", "section", "sheet-nb", "", { order: 0, kind: "problem", title: "Q1", blocks: [{ type: "markdown", text: question }], template: "lines", minHeight: 900, createdAt: now }, 5),
  ];
  const pushed = await api("/api/sync", { since: 0, changes: rows, events: [] });
  check(pushed.cursor >= 5, "the course is in the room", String(pushed.cursor));
  await h.ipad.action("syncNow");
  for (const [nb, id] of [["ref-nb", "ref-s1"], ["sheet-nb", "sheet-q1"]]) {
    const synced = await until(async () => (await h.ipad.rows(nb)).some((r) => r.id === id), 30_000);
    check(!!synced, `the iPad received ${id}`);
  }
  await h.ipad.action("openNotebook", { id: "ref-nb" });
  // NativePageLayout's HTML fallback draws plain text. Supply the real PDF and
  // problem geometry before the first stroke adopts this revision's artifact.
  const printed = () => h.ipad.action("printed", { sectionId: "ref-s1" });
  const { revision } = await printed();
  const page = h.mac.page;
  await page.goto(new URL("../../ios/PadSync/Renderer/index.html", import.meta.url).href);
  await page.emulateMedia({ media: "screen" });
  const geometry = await page.evaluate(async section => {
    const { snapshotHeight } = await window.padsyncRender(section, 0);
    return window.padsyncGeometry("chromium:sheet-links", snapshotHeight);
  }, rows.find(r => r.id === "ref-s1"));
  const pdf = await page.pdf({ width: geometry.width, height: geometry.snapshotHeight, printBackground: true });
  const upload = await fetch(`${h.macBase}/api/artifacts/${revision}`, {
    method: "PUT", headers: { cookie: `padsync_session=${h.session}`, "content-type": "application/json" },
    body: JSON.stringify({ geometry, pdf: pdf.toString("base64") }),
  });
  check(upload.status === 201, "the Worker received the HTML layout", String(upload.status));
  const stroke = await h.ipad.action("drawStroke", { sectionId: "ref-s1", points: Array.from({ length: 16 }, (_, i) => [900 + i * 10, 600 + Math.sin(i) * 8]) });
  check(stroke.saved, "the iPad wrote on the Reference");
  await until(async () => (await printed()).sheetLinks?.length, 40_000);
  const p = await printed();
  check(p.artifact?.producer === geometry.producer, "the iPad adopted the HTML layout", JSON.stringify(p.artifact));
  check(p?.problems?.length === 1, "the page's artifact records its problem", JSON.stringify(p?.problems));
  check(p?.sheetLinks?.length === 1, "the iPad shows \"Work on it on its sheet\" for it", JSON.stringify(p?.sheetLinks));
  const [px, py, pw] = p?.problems?.[0] ?? [];
  const [lx, ly, lw] = p?.sheetLinks?.[0] ?? [];
  check(Math.abs(lx + lw - (px + pw)) < 1 && Math.abs(ly - py) < 1, "in the problem's top right corner, as on the web", `link ${lx},${ly},${lw} problem ${px},${py},${pw}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { check, done } = checker();
  const h = await harness();
  try {
    await run(h, { check });
  } catch (e) {
    check(false, "the scenario ran", e.stack ?? String(e));
  } finally {
    await h.close();
  }
  done();
}
