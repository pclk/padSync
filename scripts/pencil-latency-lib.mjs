// Tip-to-visible-ink latency from high-speed video (FT-006): pure functions for
// scripts/pencil-latency.mjs, tested by tests/pencil-latency.test.ts.
//
// Ground truth is the camera: neither a web page nor UIKit can see when the display's light
// changes. Each stroke is marked in the video by the frame the Pencil tip touches the glass and the
// first frame with ink under it; latency = (firstInkFrame - contactFrame) × (1000 / cameraFps).
// One frame or less can't be told apart from zero, so such strokes are flagged, not reported as 0 ms.

/** Nearest-rank percentile of sorted numbers (p in 0..100). */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

const round = (n, d = 2) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);

/**
 * Per-stroke latencies from video marks: `{ strokeIndex, contactFrame, firstInkFrame }` rows at
 * `cameraFps`. A row whose ink frame isn't after its contact frame is an error, not a measurement.
 */
export function strokeLatencies(marks, cameraFps) {
  if (!(cameraFps > 0)) throw new Error("cameraFps must be positive");
  const frameMs = 1000 / cameraFps;
  return marks.map((m) => {
    const frames = m.firstInkFrame - m.contactFrame;
    if (!Number.isFinite(frames) || frames < 0) throw new Error(`stroke ${m.strokeIndex}: first ink frame ${m.firstInkFrame} is before contact frame ${m.contactFrame}`);
    return { strokeIndex: m.strokeIndex, frames, latencyMs: round(frames * frameMs), belowCameraResolution: frames <= 1 };
  });
}

/** Summary statistics over measured latencies (ms). */
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    medianMs: round(percentile(sorted, 50)),
    p90Ms: round(percentile(sorted, 90)),
    p95Ms: round(percentile(sorted, 95)),
    maxMs: round(sorted.at(-1) ?? null),
  };
}

/**
 * The run's report: the conditions, per-stroke latencies joined with the app's own timing sidecar
 * (by strokeIndex), and the summary. Strokes below the camera's resolution stay in the samples and
 * are counted separately. `appPipelineMedianMs` is the app's own touch → frame estimate, which
 * leaves out the display: it should be below the video's figure.
 */
export function analyze({ conditions, marks, app }) {
  const { cameraFps } = conditions;
  const per = strokeLatencies(marks, cameraFps);
  const appBy = new Map((app?.strokes ?? []).map((s) => [s.strokeIndex, s]));
  const strokes = per.map((s) => ({ ...s, app: appBy.get(s.strokeIndex) ?? null }));
  const appMs = strokes.map((s) => s.app?.touchToFrameMs).filter((v) => typeof v === "number");
  const warnings = [];
  if (strokes.length < 20) warnings.push(`only ${strokes.length} strokes: 20 or more make the median and p95 meaningful`);
  if (conditions.lowPowerMode) warnings.push("Low Power Mode was on: ProMotion is capped at 60 Hz");
  if (app && conditions.displayRefreshHz && app.maxFramesPerSecond && Math.abs(app.maxFramesPerSecond - conditions.displayRefreshHz) > 1) {
    warnings.push(`the app saw ${app.maxFramesPerSecond} Hz, the conditions say ${conditions.displayRefreshHz} Hz`);
  }
  return {
    format: "padsync.pencil-latency",
    version: 1,
    conditions: {
      hardware: conditions.hardware,
      ipadosVersion: conditions.ipadosVersion,
      appMode: conditions.appMode,
      zoom: conditions.zoom,
      displayRefreshHz: conditions.displayRefreshHz,
      cameraFps,
      frameMs: round(1000 / cameraFps),
      ...(conditions.notes ? { notes: conditions.notes } : {}),
    },
    sampleCount: strokes.length,
    belowCameraResolution: strokes.filter((s) => s.belowCameraResolution).length,
    ...summarize(strokes.map((s) => s.latencyMs)),
    appPipelineMedianMs: appMs.length ? summarize(appMs).medianMs : null,
    strokes,
    warnings,
  };
}

/** The conditions two runs must share to be compared. */
export const COMPARABLE = ["hardware", "appMode", "zoom", "displayRefreshHz"];

/**
 * A candidate run against a saved baseline: refused (`comparable: false`) when the conditions
 * differ, else the change in median, p95 and max (positive: slower).
 */
export function compare(baseline, candidate) {
  const mismatched = COMPARABLE.filter((k) => baseline.conditions[k] !== candidate.conditions[k])
    .map((k) => `${k}: ${JSON.stringify(baseline.conditions[k])} vs ${JSON.stringify(candidate.conditions[k])}`);
  if (mismatched.length) return { comparable: false, mismatched };
  const delta = (k) => round(candidate[k] - baseline[k]);
  const notes = [];
  if (baseline.conditions.cameraFps !== candidate.conditions.cameraFps) notes.push(`camera ${baseline.conditions.cameraFps} vs ${candidate.conditions.cameraFps} fps: resolution differs`);
  return {
    comparable: true,
    mismatched: [],
    medianDeltaMs: delta("medianMs"),
    p95DeltaMs: delta("p95Ms"),
    maxDeltaMs: delta("maxMs"),
    // A change within one camera frame isn't a measured change.
    withinResolution: Math.abs(candidate.medianMs - baseline.medianMs) <= Math.max(baseline.conditions.frameMs, candidate.conditions.frameMs),
    notes,
  };
}

/** Marks from CSV text: a header naming strokeIndex, contactFrame, firstInkFrame (any order). */
export function parseMarksCsv(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const head = lines.shift()?.split(",").map((s) => s.trim());
  const need = ["strokeIndex", "contactFrame", "firstInkFrame"];
  for (const k of need) if (!head?.includes(k)) throw new Error(`marks CSV needs a "${k}" column`);
  return lines.map((l) => {
    const cells = l.split(",").map((s) => Number(s.trim()));
    return Object.fromEntries(need.map((k) => [k, cells[head.indexOf(k)]]));
  });
}

/** The report as Markdown, for docs/benchmarks/. */
export function markdown(r) {
  const c = r.conditions;
  return [
    `# Pencil latency: ${c.hardware}, ${c.appMode}`,
    "",
    `- iPadOS ${c.ipadosVersion}, zoom ${c.zoom}, display ${c.displayRefreshHz} Hz, camera ${c.cameraFps} fps (${c.frameMs} ms a frame)`,
    `- ${r.sampleCount} strokes; ${r.belowCameraResolution} at or below one camera frame`,
    `- median ${r.medianMs} ms, p90 ${r.p90Ms} ms, p95 ${r.p95Ms} ms, max ${r.maxMs} ms`,
    `- the app's own touch → frame median: ${r.appPipelineMedianMs ?? "n/a"} ms (leaves out the display)`,
    ...(r.warnings.length ? ["", "Warnings:", ...r.warnings.map((w) => `- ${w}`)] : []),
    "",
    "| stroke | frames | ms | ≤ 1 frame | app touch → frame ms |",
    "| --- | --- | --- | --- | --- |",
    ...r.strokes.map((s) => `| ${s.strokeIndex} | ${s.frames} | ${s.latencyMs} | ${s.belowCameraResolution ? "yes" : ""} | ${s.app?.touchToFrameMs ?? ""} |`),
    "",
  ].join("\n");
}
