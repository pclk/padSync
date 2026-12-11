// Which screens exist where, for screenshot-tour.mjs (tested in tests/agent-skills.test.ts).

export const WEB_SCREENS = { library: "/", notebook: "/notebook?id={notebook}", cards: "/cards", sources: "/sources", settings: "/settings", doc: "/doc", "pencil-lab": "/pencil-lab" };
export const NATIVE_SCREENS = { library: "/", notebook: null, cards: "/cards", today: "/today", capture: "/?capture=1" };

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
