// FT-002: the iPad moves stroke A with the lasso into the next section; the Mac draws stroke B in
// the section A came from; the iPad scrolls far enough that the section A came from is unmounted,
// and undoes the move. In both orders — B already on the iPad before the undo, and B drawn while the
// iPad is offline so it arrives after — A ends up back where it was, B stays live, and the iPad's
// SQLite, the Mac's IndexedDB and the Worker agree after both reopen cold.
//   node scripts/two-device/ft002-concurrent-lasso-undo.mjs   (npm run build done; see README.md)
import { pathToFileURL } from "node:url";
import { bbox, strokeXY } from "./compare.mjs";
import { checker, harness, macDraw, readIndexedDb, until } from "./native-harness.mjs";

const SECTIONS = 14;

export async function run(h, { check } = checker()) {
  /** Shows the section on the Mac (its slot, then the mounted section) and draws a stroke on it. */
  async function macStrokeIn(sectionId, notebook) {
    const page = h.mac.page;
    // A mounted section can still be far offscreen while following the iPad.
    // Wait for the slot, then for the paper to settle before measuring the stroke.
    await page.locator(`[data-section-slot="${sectionId}"]`).scrollIntoViewIfNeeded({ timeout: 10_000 });
    await page.locator(`[data-section-id="${sectionId}"]`).scrollIntoViewIfNeeded({ timeout: 10_000 });
    const before = new Set((await readIndexedDb(page, notebook)).filter((r) => r.kind === "stroke").map((r) => r.id));
    await macDraw(page, sectionId, { y: 0.35 });
    const got = await until(async () => (await readIndexedDb(page, notebook)).find((r) => r.kind === "stroke" && !before.has(r.id)), 15_000);
    if (!got) throw new Error("the Mac's stroke never landed in its store");
    return got.value;
  }

  const sameGeometry = (a, b) => {
    const ba = bbox(strokeXY(a.data)), bb = bbox(strokeXY(b.data));
    return !!ba && !!bb && ba.every((v, i) => Math.abs(v - bb[i]) <= 0.5);
  };

  async function scenario(label, { offlineDuringUndo }) {
    console.log(`\n${label}`);
    const { id: notebook, sectionIds } = await h.ipad.action("createNotebook", { title: `FT-002 ${label}`, sections: SECTIONS });
    const [s1, s2] = sectionIds;
    await h.ipad.action("openNotebook", { id: notebook });
    const a = await h.ipad.action("drawStroke", { sectionId: s1, points: Array.from({ length: 16 }, (_, i) => [100 + i * 10, 150 + Math.cos(i / 2) * 15]), color: "#0f766e" });
    await h.ipad.action("syncNow");
    const original = (await h.ipad.rows(notebook)).find((r) => r.id === a.id);

    // The lasso moves A down into section 2, one undo step.
    const moved = await h.ipad.action("lassoMove", { sectionId: s1, toSectionId: s2, strokeIds: [a.id], dx: 30, dy: 60 });
    check(moved.moved === 1, "the iPad's lasso moved A into the next section");
    const afterMove = (await h.ipad.rows(notebook)).find((r) => r.id === a.id);
    check(afterMove.parentId === s2, "A's row is in section 2 after the move");
    await h.ipad.action("syncNow");

    await h.mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
    await until(async () => (await readIndexedDb(h.mac.page, notebook)).find((r) => r.id === a.id)?.parentId === s2, 20_000);

    let b;
    if (!offlineDuringUndo) {
      b = await macStrokeIn(s1, notebook);
      const there = await until(async () => (await h.ipad.rendered(s1)).strokes?.some((s) => s.id === b.id), 30_000);
      check(!!there, "B reached the iPad's canvas before the undo", there ? `${there.ms} ms` : "not after 30 s");
    } else {
      h.ipadProxy.setOffline(true);
      b = await macStrokeIn(s1, notebook);
      check(true, "B drawn on the Mac while the iPad is offline", b.id);
    }

    // Far down the notebook: section 1 (where A came from) is unmounted before the undo.
    const far = await h.ipad.action("scrollToSection", { sectionId: sectionIds[SECTIONS - 1], unmountSectionId: s1 });
    const mounted = (await h.ipad.action("mounted")).mounted;
    check(!mounted.includes(s1), "section 1 is unmounted on the iPad before the undo", `mounted: ${mounted.length} of ${SECTIONS}${far ? "" : ""}`);
    const undo = await h.ipad.action("undo");
    check(undo.undid, "the iPad undid the move");

    if (offlineDuringUndo) {
      await until(async () => (await h.ipad.rows(notebook)).find((r) => r.id === a.id)?.parentId === s1, 5_000, 25);
      h.ipadProxy.setOffline(false);
    }
    await h.ipad.action("syncNow").catch(() => {});
    await until(async () => {
      const rows = await h.ipad.rows(notebook);
      return rows.some((r) => r.id === b.id) && rows.find((r) => r.id === a.id)?.parentId === s1;
    }, 30_000);
    await h.ipad.action("syncNow").catch(() => {});

    // Both reopen cold, then the three stores.
    await h.ipad.relaunch();
    await h.ipad.action("openNotebook", { id: notebook });
    await h.ipad.action("syncNow").catch(() => {});
    const mac = await h.reopenMac();
    await mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
    const end = await h.converge(notebook, 40_000);
    check(end.ok, "the three stores agree after both reopen cold", end.ok ? JSON.stringify(end.summary) : JSON.stringify(end.firstMismatch));

    const rows = await h.ipad.rows(notebook);
    const A = rows.find((r) => r.id === a.id), B = rows.find((r) => r.id === b.id);
    check(A && A.parentId === s1 && !A.deleted && sameGeometry(A, original) && A.data.color?.toLowerCase().startsWith(original.data.color.toLowerCase().slice(0, 7)),
      "A is back in section 1 with its original geometry and colour", A ? `${A.parentId === s1 ? "s1" : A.parentId}, ${bbox(strokeXY(A.data))?.map(Math.round)} vs ${bbox(strokeXY(original.data))?.map(Math.round)}` : "missing");
    check(B && !B.deleted && B.parentId === s1 && sameGeometry(B, b), "B is live in section 1, unchanged", B ? `deleted ${B.deleted}` : "missing");
  }

  await scenario("Ordering 1: B arrives before the undo", { offlineDuringUndo: false });
  await scenario("Ordering 2: B drawn while the iPad is offline, arriving after the undo", { offlineDuringUndo: true });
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
