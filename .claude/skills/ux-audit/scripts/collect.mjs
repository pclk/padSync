import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { command, probe, verify, recoverSetup } from "../../quality-report/scripts/collect.mjs";
import { save } from "../../quality-report/scripts/history.mjs";

const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
export function compareShots(dir, previous) {
  const before = previous?.evidence.shots ?? {};
  const shots = {},
    changed = [],
    pairs = [];
  for (const folder of ["native-mac", "tour", "states"]) {
    if (!existsSync(join(dir, folder))) continue;
    for (const file of readdirSync(join(dir, folder), { recursive: true }).sort()) {
      if (!/\.png$/i.test(file)) continue;
      const key = join(folder, file),
        bytes = readFileSync(join(dir, key));
      if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) throw Error("Invalid PNG " + key);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const old = before[key] && join(previous.dir, key);
      shots[key] = hash;
      if (hash !== before[key]) changed.push(key);
      const panel = (path) =>
        path && existsSync(path)
          ? '<img loading="lazy" src="' + escape(relative(dir, path)) + '">'
          : "<div>No earlier capture</div>";
      pairs.push(
        "<h3>" +
          escape(key) +
          (hash === before[key] ? " · unchanged" : " · new or changed") +
          "</h3><section>" +
          panel(old) +
          panel(join(dir, key)) +
          "</section>",
      );
    }
  }
  const missing = Object.keys(before).filter((k) => !shots[k]);
  writeFileSync(
    join(dir, "compare.html"),
    '<!doctype html><meta charset="utf-8"><title>padSync visual audit</title><style>body{font:14px system-ui;margin:24px}section{display:grid;grid-template-columns:1fr 1fr;gap:12px}img{width:100%}</style><h2>Previous and current captures</h2>' +
      pairs.join(""),
  );
  return { shots, changed, missing };
}
const native = ["library", "notebook", "cards", "capture"];
const web = ["library", "notebook", "cards", "settings", "sources", "doc", "pencil-lab"];
const tours = { "ipad-sim": native, "iphone-sim": native, mac: web, "ipad-web": web };
const mac = [
  "library",
  "library-short",
  "notebook-1280",
  "notebook-760",
  "notebook-940",
  "notebook-940-without-chat",
  "settings",
  "settings-notebook",
  "approve",
  "sources-activity",
  "sources-compact",
  "sources-inspector",
  "sources-inspector-short",
  "sources-pipeline",
  "sources-review",
  "sources-run-log",
  "sources-settings",
  "sources-study",
  "sources-topics",
];
export const expectedShots = [
  ...Object.entries(tours).flatMap(([device, screens]) =>
    screens.map((screen) => `tour/${device}/${device}--${screen}.png`),
  ),
  ...mac.map((area) => `native-mac/native-${area}.png`),
  ...["empty", "populated"].flatMap((state) =>
    [1440, 820, 390].flatMap((width) => ["light", "dark"].map((theme) => `states/${state}-${width}-${theme}.png`)),
  ),
];
export function coverage(shots) {
  const missing = expectedShots.filter((name) => !shots[name]);
  const captured = expectedShots.length - missing.length;
  const unique = new Set(expectedShots.map((name) => shots[name]).filter(Boolean)).size;
  return { expected: expectedShots.length, captured, unique, missing };
}

export async function collect(run, history) {
  const dir = run.dir,
    failures = [],
    recoveries = [];
  const step = async (label, out, args, env) => {
    mkdirSync(out, { recursive: true });
    try {
      await recoverSetup(
        dir,
        label,
        recoveries,
        () => command(dir, label, args, env),
        () => {
          renameSync(out, join(dir, label + "-setup"));
          mkdirSync(out);
        },
      );
    } catch (e) {
      failures.push(e.message);
    }
  };
  await command(dir, "build", verify("build"));
  const states = join(dir, "states"),
    windows = join(dir, "native-mac");
  await step("states", states, probe(".claude/skills/ux-audit/scripts/states.mjs", states));
  await step("native-mac", windows, verify("mac-app"), { SHOTS: windows });
  for (const [device, screens] of Object.entries(tours)) {
    const out = join(dir, "tour", device);
    await step("tour-" + device, out, [
      "node",
      ".claude/skills/screenshot-tour/scripts/screenshot-tour.mjs",
      "--devices",
      device,
      "--screens",
      screens.join(","),
      "--out",
      out,
    ]);
  }
  const result = compareShots(dir, history[0]);
  const counts = coverage(result.shots);
  const data = { ...result, absentSinceLast: result.missing, ...counts, failures, recoveries };
  save(join(dir, "screens.json"), data);
  return {
    ...data,
    summary: `${counts.captured}/${counts.expected} captures · ${counts.unique} distinct images · ${counts.missing.length} missing · ${failures.length} failed steps`,
  };
}
