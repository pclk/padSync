// A page's handwriting is all there when a notebook opens: PencilKit can lose 512 pt tiles of ink when
// canvases are built at once or changed while they build, which left blank squares on the page for good
// (ios/PadSync/Notebook/InkTiles.swift; the ledger's `blank-tiles`). It is a race, about one page in
// four here before the fix, so this opens many. The unit tests' host never meets it.
// Needs macOS with an iPad simulator:  node scripts/two-device/ink-tiles.mjs
import { pathToFileURL } from "node:url";
import { buildApp, checker, launchNative, until } from "./native-harness.mjs";
import { acquireSimulator } from "./sim-pool.mjs";

/** The checks, on a harness already running (or `{ ipad }`): `check(ok, name, detail)`. */
export async function inkTiles(h, check) {
  const { id, sectionId, sectionIds } = await h.ipad.action("createNotebook", { title: "Ink tiles", sections: 2 });
  await h.ipad.action("openNotebook", { id });
  await until(async () => (await h.ipad.action("mounted")).mounted?.includes(sectionId), 10_000, 25);
  // Twelve rows of writing right across the page, so each tile it covers has ink to lose.
  await h.ipad.action("drawStrokes", {
    sectionId,
    strokes: Array.from({ length: 120 }, (_, i) => {
      const x = 80 + (i % 10) * 125, y = 80 + Math.floor(i / 10) * 75;
      return { points: Array.from({ length: 60 }, (_, k) => [x + k * 1.7, y + Math.sin(k / 2.2) * 13]), width: 2.6 };
    }),
  });
  const open = async (rounds, rest = {}) => {
    const sum = { opened: 0, blank: 0, mended: 0, inkMs: [] };
    for (let i = 0; i < rounds; i++) {
      const r = await h.ipad.action("openPages", { sectionId, blankSectionId: sectionIds[1], rounds: 5, ...rest });
      for (const k of ["opened", "blank", "mended"]) sum[k] += r[k];
      sum.inkMs.push(...r.inkMs);
    }
    sum.inkMs.sort((a, b) => a - b);
    const ms = sum.inkMs;
    return { ...sum, detail: `${sum.blank} of ${sum.opened} blank, ${sum.mended} mended; ink on the page after ${ms[0]} to ${ms.at(-1)} ms, half within ${ms[ms.length >> 1]} ms` };
  };
  const opened = await open(4, { settle: 3500 });
  check(opened.blank === 0, "no page opens with a blank square in its ink", opened.detail);
  // Zoomed in while PencilKit is still at work: tiles can be lost here, and must be drawn again.
  const zoomed = await open(3, { zoomAfter: 150, settle: 4000 });
  check(zoomed.blank === 0, "nor stays blank when zoomed while its ink is still being drawn", zoomed.detail);
}

export async function run(h, { check } = checker()) {
  await inkTiles(h, check);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { check, done } = checker();
  // Offline: no Worker, fault proxies, or Chromium needed.
  const sim = await acquireSimulator();
  let ipad = null;
  try {
    const app = process.env.APP ?? buildApp(sim.udid);
    ipad = await launchNative({ udid: sim.udid, app, base: "http://127.0.0.1:1", session: "", fresh: true });
    await run({ ipad }, { check });
  } catch (e) {
    check(false, "the run finished", e?.stack ?? String(e));
  } finally {
    ipad?.terminate();
    sim.release();
  }
  done();
}
