#!/usr/bin/env node
// Pencil tip-to-visible-ink latency from high-speed video (FT-006).
//
//   node scripts/pencil-latency.mjs analyze --conditions run.json --marks marks.csv [--app timing.json] [--out docs/benchmarks/name]
//   node scripts/pencil-latency.mjs compare <baseline.json> <candidate.json>
//   node scripts/pencil-latency.mjs frames <video> --at <frame>[,<frame>…] --fps <cameraFps> [--out dir]
//
// conditions: { hardware, ipadosVersion, appMode ("native"|"web"), zoom, displayRefreshHz, cameraFps,
// lowPowerMode?, notes? }. marks.csv: strokeIndex,contactFrame,firstInkFrame, one row a stroke, read
// off the video frame by frame (`frames` extracts strips around a frame with ffmpeg). --app: the
// timing sidecar the app exported (native latency run or the Pencil lab's), joined by strokeIndex.
// See docs/developer/12-testing-and-operations.md.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { analyze, compare, markdown, parseMarksCsv } from "./pencil-latency-lib.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const json = (p) => JSON.parse(readFileSync(p, "utf8"));

if (cmd === "analyze") {
  const conditions = json(flag("conditions"));
  const marks = parseMarksCsv(readFileSync(flag("marks"), "utf8"));
  const app = flag("app") ? json(flag("app")) : null;
  const report = analyze({ conditions, marks, app });
  const out = flag("out");
  if (out) {
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(`${out}.json`, JSON.stringify(report, null, 1) + "\n");
    writeFileSync(`${out}.md`, markdown(report));
    console.log(`wrote ${out}.json and ${out}.md`);
  }
  console.log(`${report.sampleCount} strokes: median ${report.medianMs} ms, p95 ${report.p95Ms} ms, max ${report.maxMs} ms; ${report.belowCameraResolution} at or below one frame (${report.conditions.frameMs} ms)`);
  for (const w of report.warnings) console.log(`warning: ${w}`);
} else if (cmd === "compare") {
  const [a, b] = rest;
  const r = compare(json(a), json(b));
  if (!r.comparable) {
    console.error(`not comparable:\n  ${r.mismatched.join("\n  ")}`);
    process.exit(2);
  }
  console.log(`median ${r.medianDeltaMs >= 0 ? "+" : ""}${r.medianDeltaMs} ms, p95 ${r.p95DeltaMs >= 0 ? "+" : ""}${r.p95DeltaMs} ms, max ${r.maxDeltaMs >= 0 ? "+" : ""}${r.maxDeltaMs} ms${r.withinResolution ? " (median within one camera frame: no measured change)" : ""}`);
  for (const n of r.notes) console.log(`note: ${n}`);
} else if (cmd === "frames") {
  const [video] = rest;
  const fps = Number(flag("fps"));
  const out = flag("out") ?? "pencil-latency-frames";
  mkdirSync(out, { recursive: true });
  for (const f of (flag("at") ?? "").split(",").filter(Boolean).map(Number)) {
    // Ten frames from two before the given one, tiled in a strip, to read contact and first ink off.
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-ss", String(Math.max(0, f - 2) / fps), "-i", video, "-frames:v", "1", "-vf", "select='lt(n\\,10)',tile=10x1", path.join(out, `frame-${f}.png`)]);
    console.log(path.join(out, `frame-${f}.png`));
  }
} else {
  console.log("usage: pencil-latency.mjs analyze|compare|frames (see the file's header)");
  process.exit(1);
}
