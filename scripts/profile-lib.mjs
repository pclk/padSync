// Workload profile comparison (FT-007), pure for tests/profile-ipad.test.ts.

/** What two runs must share for their numbers to be compared. */
export function comparability(base, cand) {
  const problems = [];
  for (const k of ["model", "osVersion", "kind"]) if (base.device?.[k] !== cand.device?.[k]) problems.push(`${k}: ${base.device?.[k]} vs ${cand.device?.[k]}`);
  // Thermal and battery numbers mean nothing across charging states.
  const thermalOnly = [];
  if (base.device?.chargingState !== cand.device?.chargingState) thermalOnly.push(`chargingState: ${base.device?.chargingState} vs ${cand.device?.chargingState}`);
  for (const r of [base, cand]) if (r.device?.initialThermalState && r.device.initialThermalState !== "nominal") thermalOnly.push(`${r === base ? "baseline" : "candidate"} started ${r.device.initialThermalState}`);
  return { comparable: problems.length === 0, problems, thermalComparable: thermalOnly.length === 0, thermalProblems: thermalOnly };
}

/**
 * Rows of { metric, baseline, candidate, change, ok } for one workload. A candidate fails a row
 * when it is more than `tolerance` (fraction) worse, or when its output is incomplete — a fast run
 * that dropped work is a failure, not a speedup.
 */
export function compareWorkload(base, cand, { tolerance = 0.1 } = {}) {
  const rows = [];
  const worse = (b, c, higherIsWorse = true) => (b === null || c === null || b === undefined || c === undefined ? false : higherIsWorse ? c > b * (1 + tolerance) + 0.5 : c < b * (1 - tolerance));
  const row = (metric, b, c, ok) => rows.push({ metric, baseline: b ?? null, candidate: c ?? null, change: typeof b === "number" && typeof c === "number" ? Math.round((c - b) * 100) / 100 : null, ok });
  row("completeness", base.completeness?.ok, cand.completeness?.ok, cand.completeness?.ok === true);
  for (const k of ["p50Ms", "p95Ms", "p99Ms"]) row(`frames.${k}`, base.frames?.[k], cand.frames?.[k], !worse(base.frames?.[k], cand.frames?.[k]));
  row("frames.hitches", base.frames?.hitches, cand.frames?.hitches, !worse(base.frames?.hitches, cand.frames?.hitches));
  row("memory.peakMiB", base.memory?.peakMiB, cand.memory?.peakMiB, !worse(base.memory?.peakMiB, cand.memory?.peakMiB));
  row("durationS", base.durationS, cand.durationS, !worse(base.durationS, cand.durationS));
  return rows;
}

/** Text table for a terminal. */
export function table(name, rows) {
  const lines = [`${name}`, ...rows.map((r) => `  ${r.ok ? "✓" : "✗"} ${r.metric.padEnd(16)} ${String(r.baseline).padStart(9)} → ${String(r.candidate).padEnd(9)} ${r.change === null ? "" : `(${r.change >= 0 ? "+" : ""}${r.change})`}`)];
  return lines.join("\n");
}
