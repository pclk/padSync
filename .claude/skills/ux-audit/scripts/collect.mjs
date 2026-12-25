import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { command, probe, verify } from "../../quality-report/scripts/collect.mjs";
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
export async function collect(run, history) {
  const dir = run.dir,
    failures = [];
  for (const f of ["tour", "native-mac", "states"]) mkdirSync(join(dir, f), { recursive: true });
  const step = async (label, args, env) => {
    try {
      await command(dir, label, args, env);
    } catch (e) {
      failures.push(e.message);
    }
  };
  await command(dir, "build", verify("build"));
  await step("states", probe(".claude/skills/ux-audit/scripts/states.mjs", join(dir, "states")));
  await step("native-mac", verify("mac-app"), { SHOTS: join(dir, "native-mac") });
  const devices = { "ipad-sim": 4, "iphone-sim": 4, mac: 7, "ipad-web": 7 };
  for (const [device, count] of Object.entries(devices)) {
    const out = join(dir, "tour", device);
    mkdirSync(out, { recursive: true });
    await step("tour-" + device, [
      "node",
      ".claude/skills/screenshot-tour/scripts/screenshot-tour.mjs",
      "--devices",
      device,
      "--screens",
      count === 4 ? "library,notebook,cards,capture" : "library,notebook,cards,settings,sources,doc,pencil-lab",
      "--out",
      out,
    ]);
    if (readdirSync(out, { recursive: true }).filter((n) => n.endsWith(".png")).length < count)
      failures.push("Incomplete " + device + " captures");
  }
  const result = compareShots(dir, history[0]);
  const names = Object.keys(result.shots);
  if (names.filter((n) => n.startsWith("states/")).length < 12) failures.push("Incomplete window and theme captures");
  for (const area of ["library", "settings", "notebook", "sources"])
    if (!names.some((n) => n.startsWith("native-mac/native-" + area))) failures.push("Missing native Mac " + area);
  save(join(dir, "screens.json"), { ...result, failures });
  return {
    ...result,
    failures,
    summary: `${names.length} captures · ${result.changed.length} new or changed · ${result.missing.length} missing. ${failures.join(" ")}`,
  };
}
