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

Also scan recent changes in the Worker, bridge, browser, native Mac and iOS. Rotate one deeper measurement across the five, prioritizing changes, slow actions and previous regressions. Use project harnesses with the same release conditions, local data and device. Use PADSYNC_RUN_BENCHMARKS=1 only for a named microbenchmark. Avoid timing while another build loads the Mac. For physical sync or Pencil timing only use actual hardware readings. For AI time to first token include model, effort and cache state. For costs use the cf-usage skill and measured study hours for that period. Never invent a denominator. Aggregate sustained memory growth after warm-up. Record unavailable measurements and why.

Save readings.json as an array. Each entry needs kind, environment (device, OS, configuration, workload, model if applicable), samples and proof (local log name). Use [] with an explanation when unavailable. Kinds and units are local-sync (ms, 50 target), frame-120hz (ms, 8.33), notebook (ms, 300), interaction (ms, 100), first-token and hot-path (ms), memory-growth (MB) and cost-per-study-hour (USD). Five or more samples enable regression detection. Compare to previous readings under the same conditions. Only confirmed speed regressions qualify for edits. Include the exact metric name from timings.json or "kind · environment" in the finding's metric field.

For an eligible repair, use Gemini Helium high on antigravity_personal to write the change, as in the existing optimization schedule. Give it the baseline, files and invariants. Re-run `node "$Q" after "$id"` and the same affected deeper benchmark with at least five warm measurements. Compare raw medians against the pre-fix timings and investigate collateral changes. Keep only reproducible gains with unchanged correctness and UX. Document the result in PERF_LEDGER.md for a kept change. Record unsuccessful hypotheses in the shared history. Follow the protocol for verification, shipping and outcome.
