import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { arch, cpus, release } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { browserLane } from "../../../../scripts/host-lock.mjs";
import { changedFiles } from "../../quality-report/scripts/rotation.mjs";
import { areas, focusPlan, persistent, targetFor } from "./focus.mjs";
import { command, read, recoverSetup } from "../../quality-report/scripts/collect.mjs";
import { save } from "../../quality-report/scripts/history.mjs";

export function median(values) {
  const a = [...values].sort((x, y) => x - y);
  return (a[Math.floor(a.length / 2)] + a[Math.floor((a.length - 1) / 2)]) / 2;
}
export function measure(batches, previous) {
  if (batches.length < 5) throw Error("Need five measured runs");
  const series = new Map();
  for (const { results } of batches) {
    const seen = new Set();
    if (!results?.length) throw Error("Empty measurement");
    for (const { name, ms, status } of results) {
      if (!name || seen.has(name) || !Number.isFinite(ms) || ms < 0 || (typeof status === "number" && status >= 400))
        throw Error("Invalid action result " + name);
      seen.add(name);
      if (!series.has(name)) series.set(name, []);
      series.get(name).push(ms);
    }
  }
  const metrics = [];
  const missing = new Set(previous.flatMap((e) => e.metrics.map((x) => x.name)));
  for (const [name, values] of series) {
    if (values.length !== batches.length) {
      missing.add(name);
      continue;
    }
    missing.delete(name);
    const ms = median(values);
    const prior = previous
      .flatMap((e) => e.metrics.filter((m) => m.name === name && !m.regressed).map((m) => m.ms))
      .slice(0, 7);
    const before = prior.length ? median(prior) : null;
    const threshold = before === null ? Infinity : before + Math.max(5, before * 0.1);
    const regressed = values.filter((v) => v > threshold).length >= Math.ceil(values.length * 0.8);
    const target = targetFor(name);
    const earlier = previous.flatMap((e) => e.metrics.filter((m) => m.name === name));
    metrics.push({
      name,
      ms,
      before,
      regressed,
      target,
      overBudget: ms > target,
      values,
      persistent: persistent(values, target, earlier),
    });
  }
  if (!metrics.length) throw Error("No repeatable actions");
  return { metrics, regressions: metrics.filter((m) => m.regressed), missing: [...missing] };
}

export async function collect(run, history) {
  const schema = createHash("sha256").update(readFileSync("scripts/benchmark-app.mjs")).digest("hex");
  const env = [arch(), release(), cpus()[0]?.model, process.version, schema].join("/");
  const same = history.map((r) => r.evidence).filter((e) => e.env === env);
  const batches = [],
    recoveries = [];
  const unlock = await browserLane({ base: null, alone: true });
  try {
    await command(run.dir, "production", ["npm", "run", "build"], { PADSYNC_FAST_BUILD: "" });
    for (let i = 0; i <= 5; i++) {
      const path = join(run.dir, "bench-" + i + ".json");
      await recoverSetup(run.dir, "bench-" + i, recoveries, async (label) => {
        const server = createServer().listen(0, "127.0.0.1");
        await once(server, "listening");
        const port = server.address().port;
        await new Promise((done) => server.close(done));
        await command(run.dir, label, ["node", "scripts/benchmark-app.mjs", "--out", path], {
          BENCH_PORT: String(port),
        });
      });
      if (i) batches.push(read(path));
    }
  } finally {
    unlock();
  }
  const result = measure(batches, same);
  const focus =
    run.evidence?.focus ??
    focusPlan(run.day, history, changedFiles(history, run.revision), result.metrics, run.lastAttempt);
  save(join(run.dir, "focus.json"), focus);
  for (const area of areas) {
    if (
      area.prefix &&
      !result.metrics.some((m) => m.name.startsWith(area.prefix)) &&
      !result.missing.some((name) => name.startsWith(area.prefix))
    )
      result.missing.push(area.prefix);
  }
  const n = result.metrics.filter((m) => m.overBudget).length;
  save(join(run.dir, "timings.json"), { env, ...result });
  return {
    env,
    ...result,
    focus,
    recoveries,
    summary: `${result.metrics.length} web actions · ${result.regressions.length} regressions · ${n} over target · ${same.length} comparable nights · ${result.missing.length} missing or unstable actions`,
  };
}

// Supplement the comparable browser timings with measurements captured by other
// project harnesses. A change of hardware, model, build or workload starts a new series.
const units = {
  "local-sync": ["ms", 50, 3],
  "frame-120hz": ["ms", 8.33, 0.5],
  "first-token": ["ms", null, 50],
  "memory-growth": ["MB", null, 5],
  "cost-per-study-hour": ["USD", null, 0.01],
  notebook: ["ms", 300, 10],
  interaction: ["ms", 100, 5],
  ...Object.fromEntries(areas.filter((o) => o.kind).map((o) => [o.kind, ["ms", o.target, 0.1]])),
  "hot-path": ["ms", null, 0.01],
};
export function compareReadings(rows, history) {
  const seen = new Set();
  return rows.map((row) => {
    const { kind, environment, samples } = row;
    if (
      !Object.hasOwn(units, kind) ||
      typeof environment !== "string" ||
      !environment.trim() ||
      !Array.isArray(samples) ||
      !samples.length ||
      !samples.every((x) => Number.isFinite(x) && x >= 0)
    )
      throw Error("Invalid reading");
    const [unit, target, floor] = units[kind];
    const name = kind + " · " + environment;
    if (seen.has(name)) throw Error("Duplicate reading");
    seen.add(name);
    const series = history
      .flatMap((h) => h.evidence.readings ?? [])
      .filter((m) => m.name === name && m.samples?.length >= 5);
    const previous = series.filter((m) => !m.regressed).slice(0, 7);
    const before = previous.length ? median(previous.map((m) => m.value)) : null;
    const value = median(samples);
    const regressed =
      before !== null &&
      samples.length >= 5 &&
      samples.filter((v) => v > before + Math.max(floor, before * 0.1)).length >= Math.ceil(samples.length * 0.8);
    return {
      name,
      unit,
      target,
      value,
      before,
      regressed,
      samples,
      persistent: persistent(samples, target, series),
      overBudget: target != null && value > target,
      proof: row.proof,
    };
  });
}
