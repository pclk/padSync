---
name: perf-guard
description: Monitor performance regressions on matching padSync builds, investigate action latency and resource use, and validate measured optimizations. Use for the nightly performance pass.
---

Follow the audit protocol in ../quality-report/SKILL.md. Read PERF_LEDGER.md and recent commits first.

```sh
Q=.claude/skills/quality-report/scripts/quality.mjs
node "$Q" run perf-guard
```

Inspect timings.json. A production build, a warm-up and five fresh-room runs measure browser actions and Worker endpoints. The reference is the median of up to seven earlier comparable non-regressed nights. Four of five samples must exceed it by both 10% and 5 ms. Investigate unstable or absent actions before trusting a speedup.

## Focused Neon measurement

Use focus.json. One rotation covers Library, notebook, ink, Cards, Sources, navigation, Worker, bridge, iPad storage and native Mac scrolling. The planner favors persistent misses, regressions and recent changes among areas still to cover. Keep its assigned workload, path and target in milliseconds.

Use the T3 catalog and delegate one measurement and diagnosis to Gemini 4 Neon (antigravity_personal, gemini-4-neon, thought_level high), shared in this checkout. Give it focus.json, timings.json, raw logs, relevant rechecks and matching ledger entries. Require that it test the workload against the target, identify the limiting step in that area, quantify the gap and recommend one experiment or explain why the target is already met. No app or benchmark edits, shipping or further delegates. Have it save neon.json with model, area (focus key), summary, proof (relative filename) and independently confirmed prior keys in verifiedKeys. Mark blocked if Neon is unavailable.

For browser or Worker, Neon checks the five raw production samples against the assigned budget and traces the measured path in code. No repeat of the whole browser run. Routes use visible content at animation frames. Stroke release measures synthetic pointer up through a subsequent frame. Neither measures Pencil latency. For bridge or native, Neon runs only the selected harness below with a warm-up and five comparable samples. Set PADSYNC_RUN_BENCHMARKS=1 only for the named microbenchmark. Keep logs, respect shared lanes and use the project's Apple build tooling for native app tests. Avoid competing builds.

- bridge-svg uses rasterizeSvg 800x600 p50 from scripts/perf-bench.ts filtered to 3. Bridge.
- ipad-save uses the 200-stroke save line from release PadData benchmarkPadDataHotPaths on this Mac. Identify this as a package benchmark.
- mac-scroll uses warm p95Ms from LibraryScrollPerformanceTests/testAllNotebooksScrollBenchmark.

Record readings with the exact kind above. If unavailable, preserve the failure log and reason. An unmeasured focus makes the audit partial. Inspect focus-result.json after finish. Three comparable runs with at least four of five samples above target warrant investigation even on a slow baseline. Do not automatically edit solely for a target miss.

For other measurements only use real hardware for sync and Pencil timing. For AI time to first token include model, effort and cache state. For costs use cf-usage and measured study hours. Aggregate memory growth after warm-up. Explain unavailable measurements.

Save readings.json as an array. Each entry needs kind, environment (device, OS, configuration, workload, model if applicable), samples and proof (local log name). Use [] with an explanation when unavailable. Kinds and units are local-sync (ms, 50 target), frame-120hz (ms, 8.33), notebook (ms, 300), interaction (ms, 100), first-token and hot-path (ms), memory-growth (MB) and cost-per-study-hour (USD). Five or more samples enable regression detection. Compare to previous readings under the same conditions. Only confirmed speed regressions qualify for edits. Include the exact metric name from timings.json or "kind · environment" in the finding's metric field.

For an eligible repair, use Gemini Helium high on antigravity_personal to write the change, as in the existing optimization schedule. Give it the baseline, target, files, Neon diagnosis and invariants for this focus. Pick only an eligible finding for the assigned metric. Re-run `node "$Q" after "$id"` and the same affected deeper benchmark with at least five warm measurements. Compare raw medians against the pre-fix timings and investigate collateral changes. Have Neon verify that workload again and give measured before, after, remaining gap and target status. Keep only reproducible gains with unchanged correctness and UX. Document the result in PERF_LEDGER.md for a kept change. Record unsuccessful hypotheses in the shared history. Follow the protocol for verification, shipping and outcome.
