// Which screens exist where, for screenshot-tour.mjs (tested in tests/agent-skills.test.ts).

export const WEB_SCREENS = { library: "/", notebook: "/notebook?id={notebook}", cards: "/cards", sources: "/sources?course=tour-course", settings: "/settings", doc: "/doc", "pencil-lab": "/pencil-lab" };
export const NATIVE_SCREENS = { library: "/", notebook: null, cards: "/cards", today: "/today", capture: "/?capture=1" };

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
