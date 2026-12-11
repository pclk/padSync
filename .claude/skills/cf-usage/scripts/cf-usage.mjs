#!/usr/bin/env node
// Real Cloudflare usage for padSync (Workers, Durable Objects, SQLite rows, R2) from the GraphQL
// Analytics API, projected to a month, priced against the Workers Paid plan, compared with the
// previous period, and set beside the app's own forecast for each sync preset
// (src/lib/usage-forecast.ts, what Settings → Performance shows).
//
//   node .claude/skills/cf-usage/scripts/cf-usage.mjs [--since 2026-12-01] [--until 2026-12-10] [--days 7]
//        [--compare]            also the period of the same length just before
//        [--preset fast]        what-if: the forecast for a preset (saver | balanced | fast) vs today's real usage
//
// Read-only. Auth: CLOUDFLARE_API_TOKEN if set, else the cf CLI's own login (`cf auth whoami` refreshes it).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { config, emit, HOME, parseArgs, REPO, run } from "../../_lib/padsync.mjs";

// Workers Paid ($5/month) included amounts and overage prices. Included amounts match
// src/lib/usage-forecast.ts PLAN; prices from developers.cloudflare.com/{workers,durable-objects,r2}/platform/pricing
// (read 2026-12-02). Re-check them there before quoting money to the user.
export const PRICING = {
  base: 5,
  hardCap: 10,
  workerRequests: { included: 10_000_000, perMillion: 0.3 },
  workerCpuMs: { included: 30_000_000, perMillion: 0.02 },
  doRequests: { included: 1_000_000, perMillion: 0.15 },
  doGbSeconds: { included: 400_000, perMillion: 12.5 },
  rowsRead: { included: 25_000_000_000, perMillion: 0.001 },
  rowsWritten: { included: 50_000_000, perMillion: 1.0 },
  r2StorageGb: { included: 10, perUnit: 0.015 },
  r2ClassA: { included: 1_000_000, perMillion: 4.5 },
  r2ClassB: { included: 10_000_000, perMillion: 0.36 },
};
const WS_RATIO = 20;
const GB_PER_OBJECT = 0.128;
const CLASS_A = /^(PutObject|CopyObject|CompleteMultipartUpload|CreateMultipartUpload|UploadPart|UploadPartCopy|ListObjects|ListObjectsV2|ListBuckets|ListMultipartUploads|ListParts|PutBucket\w*|DeleteBucket\w*|LifecycleStorageTierTransition)$/;

// ---------------------------------------------------------------------------------------------
// Pure (tested).

/** GraphQL account node → raw totals for the period. activeTime/wallTime are microseconds. */
export function totalsOf(acc) {
  const sum = (arr, k) => (arr ?? []).reduce((n, g) => n + (g.sum?.[k] ?? 0), 0);
  const w = acc.workersInvocationsAdaptive ?? [];
  const r2 = acc.r2OperationsAdaptiveGroups ?? [];
  const inbound = sum(acc.durableObjectsPeriodicGroups, "inboundWebsocketMsgCount");
  return {
    workerRequests: sum(w, "requests"),
    workerErrors: sum(w, "errors"),
    workerCpuMs: sum(w, "cpuTimeUs") / 1000,
    doInvocations: sum(acc.durableObjectsInvocationsAdaptiveGroups, "requests"),
    doInboundWs: inbound,
    doOutboundWs: sum(acc.durableObjectsPeriodicGroups, "outboundWebsocketMsgCount"),
    // Billed DO requests: invocations plus incoming WebSocket messages at 20:1.
    doRequests: sum(acc.durableObjectsInvocationsAdaptiveGroups, "requests") + inbound / WS_RATIO,
    doGbSeconds: (sum(acc.durableObjectsPeriodicGroups, "activeTime") / 1e6) * GB_PER_OBJECT,
    rowsRead: sum(acc.durableObjectsPeriodicGroups, "rowsRead"),
    rowsWritten: sum(acc.durableObjectsPeriodicGroups, "rowsWritten"),
    r2ClassA: r2.filter((g) => CLASS_A.test(g.dimensions?.actionType ?? "")).reduce((n, g) => n + (g.sum?.requests ?? 0), 0),
    r2ClassB: r2.filter((g) => !CLASS_A.test(g.dimensions?.actionType ?? "")).reduce((n, g) => n + (g.sum?.requests ?? 0), 0),
    r2StorageGb: Math.max(0, ...(acc.r2StorageAdaptiveGroups ?? []).map((g) => g.max?.payloadSize ?? 0)) / 1e9,
  };
}

/** Totals over `days` → a 30-day month, each with its share of the included amount and its overage cost. */
export function monthly(t, days) {
  const scale = 30 / days;
  const rows = [];
  let cost = PRICING.base;
  for (const [key, p] of Object.entries(PRICING)) {
    if (typeof p !== "object") continue;
    const used = key === "r2StorageGb" ? t[key] : (t[key] ?? 0) * scale;
    const over = Math.max(0, used - p.included);
    const c = p.perMillion ? (over / 1e6) * p.perMillion : over * (p.perUnit ?? 0);
    cost += c;
    rows.push({ key, used: Math.round(used * 100) / 100, included: p.included, share: Math.round((used / p.included) * 10000) / 100, overageCost: Math.round(c * 100) / 100 });
  }
  rows.sort((a, b) => b.share - a.share);
  return { rows, cost: Math.round(cost * 100) / 100, limit: rows[0] };
}

export function change(before, after) {
  return Object.fromEntries(Object.keys(after).filter((k) => typeof after[k] === "number").map((k) => [k, before[k] ? Math.round(((after[k] - before[k]) / before[k]) * 1000) / 10 : null]));
}

// ---------------------------------------------------------------------------------------------

async function token() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  await run("cf", ["auth", "whoami"], { quiet: true, timeout: 30_000 });
  const f = path.join(HOME, ".config/cloudflare/config/default.json");
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, "utf8")).oauth_token ?? null;
}

const QUERY = `query($a:String!,$s:Date!,$e:Date!){viewer{accounts(filter:{accountTag:$a}){
 workersInvocationsAdaptive(limit:1000,filter:{date_geq:$s,date_leq:$e}){sum{requests subrequests errors cpuTimeUs} dimensions{scriptName}}
 durableObjectsInvocationsAdaptiveGroups(limit:1000,filter:{date_geq:$s,date_leq:$e}){sum{requests wallTime}}
 durableObjectsPeriodicGroups(limit:1000,filter:{date_geq:$s,date_leq:$e}){sum{activeTime inboundWebsocketMsgCount outboundWebsocketMsgCount rowsRead rowsWritten cpuTime}}
 r2OperationsAdaptiveGroups(limit:1000,filter:{date_geq:$s,date_leq:$e}){sum{requests} dimensions{actionType}}
 r2StorageAdaptiveGroups(limit:5,filter:{date_geq:$s,date_leq:$e},orderBy:[date_DESC]){max{payloadSize objectCount} dimensions{date}}
}}}`;

async function query(tok, account, s, e) {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { a: account, s, e } }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = await r.json();
  if (j.errors?.length) throw new Error(j.errors.map((x) => x.message).join("; "));
  return j.data.viewer.accounts[0] ?? {};
}

const day = (d) => d.toISOString().slice(0, 10);

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs();
  const cfg = config();
  const until = a.until ? new Date(`${a.until}T00:00:00Z`) : new Date(Date.now() - 86_400_000);
  const since = a.since ? new Date(`${a.since}T00:00:00Z`) : new Date(until.getTime() - (Number(a.days ?? 7) - 1) * 86_400_000);
  const days = Math.round((until - since) / 86_400_000) + 1;
  const tok = await token();
  if (!tok) { emit({ ok: false, needsUser: ["Not signed in to Cloudflare: run `cf auth login` (or set CLOUDFLARE_API_TOKEN)."] }); process.exit(1); }
  let acc;
  try { acc = await query(tok, cfg.cfAccountId, day(since), day(until)); } catch (e) {
    emit({ ok: false, steps: [{ name: "GraphQL analytics", ok: false, detail: e.message }], needsUser: /auth|token|permission/i.test(e.message) ? ["The Cloudflare login can't read analytics: `cf auth login` again (Account Analytics read)."] : [] });
    process.exit(1);
  }
  const t = totalsOf(acc);
  const m = monthly(t, days);
  const out = { ok: true, period: { since: day(since), until: day(until), days }, totals: t, month: m };
  if (a.compare) {
    const pUntil = new Date(since.getTime() - 86_400_000);
    const pSince = new Date(pUntil.getTime() - (days - 1) * 86_400_000);
    const prev = totalsOf(await query(tok, cfg.cfAccountId, day(pSince), day(pUntil)));
    out.previous = { since: day(pSince), until: day(pUntil), totals: prev, month: monthly(prev, days) };
    out.changePct = change(prev, t);
  }
  // The app's forecast for each preset, to set beside the real numbers (it models one person studying 4 h/day).
  process.removeAllListeners("warning");
  const [{ forecastUsage }, { SYNC_PRESETS, DEFAULT_SYNC_CONFIG }] = await Promise.all([import(path.join(REPO, "src/lib/usage-forecast.ts")), import(path.join(REPO, "src/lib/sync-policy.ts"))]);
  out.forecast = Object.fromEntries(Object.entries(SYNC_PRESETS).map(([k, v]) => {
    const f = forecastUsage({ ...DEFAULT_SYNC_CONFIG, ...v.config });
    return [k, { limit: f.limit.key, share: Math.round(f.limit.share * 1000) / 10, doRequests: Math.round(f.resources.find((r) => r.key === "doRequests")?.used ?? 0) }];
  }));
  if (a.preset) {
    const p = out.forecast[a.preset];
    if (!p) { emit({ ok: false, needsUser: [`--preset one of ${Object.keys(out.forecast).join(", ")}`] }); process.exit(1); }
    const realDo = m.rows.find((r) => r.key === "doRequests");
    out.whatIf = { preset: a.preset, forecastDoRequests: p.doRequests, realDoRequestsPerMonth: realDo.used, note: "The forecast models a 4 h/day study load; the real figure includes everything (bridge check-ins, other devices, tests against production). Compare shapes, not exact numbers." };
  }
  out.steps = [
    { name: `period ${out.period.since} → ${out.period.until} (${days} days)`, ok: true },
    { name: "projected month", ok: m.cost <= PRICING.hardCap, detail: `$${m.cost} (base $${PRICING.base}; hard cap $${PRICING.hardCap}); closest limit ${m.limit.key} at ${m.limit.share}%` },
    ...(t.workerErrors ? [{ name: "Worker errors", ok: t.workerErrors / Math.max(1, t.workerRequests) < 0.01, detail: `${t.workerErrors} of ${t.workerRequests} requests` }] : []),
  ];
  emit(out);
}
