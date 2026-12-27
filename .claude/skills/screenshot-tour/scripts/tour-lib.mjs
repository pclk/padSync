// Which screens exist where, and what a picture waits for, for screenshot-tour.mjs (tested in
// tests/agent-skills.test.ts).

import { until } from "../../_lib/padsync.mjs";

export const WEB_SCREENS = { library: "/", notebook: "/notebook?id={notebook}", cards: "/cards", sources: "/sources?course=tour-course", settings: "/settings", doc: "/doc", "pencil-lab": "/pencil-lab" };
export const NATIVE_SCREENS = { library: "/", notebook: null, cards: "/cards", capture: "/?capture=1" };

/** The course the Sources screen opens (Sources always belong to one), as /api/sync rows: files in each state. */
export function tourCourse(now = Date.now()) {
  const row = (id, kind, data, n) => ({ id, kind, notebookId: "tour-course", parentId: "", deleted: 0, data, hlc: `${now}-000${n}-tour` });
  const files = [["Week 1/Sets.pdf", "processed"], ["Week 2/Logic.pdf", "new"], ["Week 2/Tutorial 2.pdf", "new"], ["Week 3/Proofs.pdf", "failed"]];
  return [
    row("tour-course", "folder", { name: "CS1231S Discrete Structures", createdAt: now, course: { code: "CS1231S", concepts: [{ id: "C1", label: "Logic", week: 1 }] } }, 1),
    ...files.map(([file, state], i) => row(`tour-source-${i}`, "source", { name: file.split("/").pop(), path: file, class: "readable", origin: "folder",
      fingerprint: `tour-${i}`, size: 200_000, modifiedAt: now, state, addedAt: now, seenAt: now }, i + 2)),
  ];
}

/** Waits until `read()`'s rows hold `count` strokes. Throws when they don't: a page photographed
 *  before its ink arrives looks like a page that lost it. */
export async function inkArrived(read, count, where, { ms = 30_000, every = 250 } = {}) {
  let got = 0;
  const all = await until(async () => {
    got = (await read()).filter((r) => r.kind === "stroke" && !r.deleted).length;
    return got >= count;
  }, ms, every);
  if (!all) throw new Error(`${got} of ${count} strokes reached ${where} in ${ms / 1000} s`);
}

/** Throws when something else is over the native app, such as iOS asking for a permission: the
 *  picture would show that instead. (An older build under PADSYNC_REPO doesn't say.) */
export async function onScreen(app, { ms = 5_000, every = 250 } = {}) {
  if (!(await until(async () => (await app.health()).active !== false, ms, every))) throw new Error("a system alert is over the app");
}

/** Which (device, screen) pairs run and which are skipped (with why). Pure (tested). */
export function planTour(devices, screens) {
  const shots = [];
  const skipped = [];
  for (const d of devices) {
    const native = d.endsWith("-sim");
    for (const s of screens) {
      const table = native ? NATIVE_SCREENS : WEB_SCREENS;
      if (!(s in table)) skipped.push({ device: d, screen: s, reason: native ? "not on iOS (it opens on the Mac, plan §2.3)" : "no such web screen" });
      else if (d === "iphone-sim" && (s === "notebook" || s === "library")) shots.push({ device: d, screen: s, note: "the iPhone's read-only reader" });
      else shots.push({ device: d, screen: s });
    }
  }
  return { shots, skipped };
}
