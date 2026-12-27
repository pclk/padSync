import { rotate } from "../../quality-report/scripts/rotation.mjs";

// A budget belongs to a particular workload. Browser targets refer to the seeded
// local build. Native and bridge targets use the fixtures in PERF_LEDGER.md.
export const areas = [
  [
    "library",
    "src/components/Library",
    "Warm reload Library",
    200,
    "40 cached notebooks, first visible seeded notebook",
  ],
  [
    "notebook",
    "src/components/Notebook",
    "SPA open heavy notebook",
    300,
    "Library click through first visible section of 600-stroke notebook",
  ],
  [
    "ink",
    "src/ink",
    "Stroke release",
    50,
    "Synthetic pointer release through next paint, excluding the drawing gesture",
  ],
  ["cards", "src/components/cards", "Open /cards", 200, "Ready review surface with 200 cards and states"],
  ["sources", "src/components/sources", "Open /sources", 200, "Populated course mounting PipelineWorkspace with 12 seeded source files"],
  ["navigation", "src/components/Settings", "SPA navigate Settings", 100, "Settings to populated Library"],
  ["worker", "worker/src", "API GET /notebooks", 50, "Local page history request including response body"],
  ["bridge", "bridge/", null, 15, "scripts/perf-bench.ts, 3. Bridge, rasterizeSvg 800x600", "bridge-svg"],
  [
    "ipad",
    "ios/",
    null,
    5,
    "PadData release benchmarkPadDataHotPaths, save rewrite 200 strokes (keepRevision)",
    "ipad-save",
  ],
  [
    "mac",
    "mac/",
    null,
    4,
    "LibraryScrollPerformanceTests/testAllNotebooksScrollBenchmark, LIBRARY_SCROLL_BENCH_WARM p95Ms",
    "mac-scroll",
  ],
].map(([key, path, prefix, target, workload, kind]) => ({ key, path, prefix, target, workload, kind }));

export function targetFor(name) {
  return (
    areas.find((o) => o.prefix && name.startsWith(o.prefix))?.target ??
    (/^API GET/.test(name)
      ? 50
      : /^(Draw|Library|SPA navigate)/.test(name)
        ? 100
        : /^(Open heavy notebook|Open \/settings)/.test(name)
          ? 300
          : 500)
  );
}

export function persistent(samples, target, previous) {
  const missed = (values) =>
    values?.length >= 5 && values.filter((v) => v > target).length >= Math.ceil(values.length * 0.8);
  return (
    target != null &&
    missed(samples) &&
    previous.length >= 2 &&
    previous.slice(0, 2).every((m) => m.target === target && missed(m.values ?? m.samples))
  );
}

export function focusPlan(day, history, files, metrics, last = history[0]?.evidence) {
  const options = areas.map((area) => {
    const m = area.prefix && metrics.find((m) => m.name.startsWith(area.prefix));
    const changed = files.filter((p) => p.startsWith(area.path)).slice(0, 3);
    const prior = history.flatMap((r) => r.evidence.readings ?? []).find((r) => r.name.startsWith(area.kind + " · "));
    return {
      ...area,
      changed,
      metric: m?.name,
      baseline: m?.ms ?? null,
      priority:
        (m?.persistent || prior?.persistent ? 8 : 0) +
        (m?.regressed || prior?.regressed ? 4 : 0) +
        (m?.overBudget || prior?.overBudget ? 2 : 0) +
        Number(!!changed.length),
    };
  });
  return rotate(options, day, last?.focus?.rotation, (o) => o.priority);
}

export function focusResult(focus, metrics, readings) {
  const m = focus.prefix
    ? metrics.find((m) => m.name.startsWith(focus.prefix))
    : readings.find((m) => m.name.startsWith(focus.kind + " · "));
  if (!m || (m.values ?? m.samples).length < 5) return { ...focus, status: "unmeasured" };
  const measured = m.ms ?? m.value;
  return {
    ...focus,
    metric: m.name,
    measured,
    gap: +(measured - focus.target).toFixed(3),
    status: measured > focus.target ? "over target" : "met",
  };
}
