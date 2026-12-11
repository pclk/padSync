#!/usr/bin/env node
// Reads a report the user pasted (sync stats, a chat latency report, a bridge job trace, or a Pencil
// recording), says what it is, which stages dominate and where each lives in the code, and compares it
// with the previous report of the same kind.
//
//   pbpaste | node .claude/skills/triage-report/scripts/triage.mjs
//   node .claude/skills/triage-report/scripts/triage.mjs --file report.txt [--label "after the socket fix"] [--no-save]
//   node .claude/skills/triage-report/scripts/triage.mjs --history sync|latency|job     # past parsed reports
//
// Parsed reports are kept in ~/.padsync/reports/<kind>/ (no notebook content is in them).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { emit, parseArgs, REPO, STATE_DIR } from "../../_lib/padsync.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const STAGES = JSON.parse(readFileSync(path.join(HERE, "../stages.json"), "utf8"));
const REPORTS = path.join(STATE_DIR, "reports");

// ---------------------------------------------------------------------------------------------
// Detection and parsing (pure, tested).

export function detect(text) {
  const t = text.trim();
  if (/^padSync sync stats/m.test(t)) return "sync";
  if (/# padSync chat latency report/.test(t)) return "latency";
  if (t.startsWith("{")) {
    try {
      const j = JSON.parse(t);
      if (j.format === "padsync.pencil-recording") return "pencil";
      if (j.trace && (j.jobId || j.agent)) return "job";
    } catch { /* not JSON */ }
  }
  return "unknown";
}

const num = (s) => (s === "—" || s === undefined ? null : Number(s));

/** "padSync sync stats" text (newlines kept or collapsed) → structured. */
export function parseSync(text) {
  const head = /padSync sync stats · (\S+) · last (\d+) of up to (\d+) edit requests(?: since (\S+))?/.exec(text);
  const device = /Device: ([^\n]*?)(?=\s+Config:|\n|$)/.exec(text)?.[1]?.trim() ?? null;
  const cfgText = /Config: ([^\n]*?ms)/.exec(text)?.[1] ?? "";
  const config = {};
  for (const m of cfgText.matchAll(/([a-z][a-z ]*?) (\d+)/g)) config[m[1].trim().replace(/\s+/g, "_")] = Number(m[2]);
  const groups = [...text.matchAll(/(Received edits|Sent edits|All edits) n=(\d+)/g)].slice(0, 3).map((m) => ({ label: m[1], n: Number(m[2]) }));
  const rows = {};
  for (const label of Object.keys(STAGES.sync)) {
    const esc = label.trim().replace(/[.*+?^${}()|[\]\\→]/g, (c) => (c === "→" ? "→" : `\\${c}`));
    const re = new RegExp(`(?:^|\\s)${esc}\\s+((?:(?:\\d+|—) / (?:\\d+|—)\\s*){1,3})`, "m");
    const m = re.exec(text);
    if (!m) continue;
    const pairs = [...m[1].matchAll(/(\d+|—) \/ (\d+|—)/g)].map((p) => ({ avg: num(p[1]), max: num(p[2]) }));
    rows[label.trim()] = Object.fromEntries(groups.map((g, i) => [g.label, pairs[i] ?? { avg: null, max: null }]));
  }
  const stalls = [...text.matchAll(/^\s{2}([^:\n]+): (\d+)(?: · longest (\d+) ms)?$/gm)].map((m) => ({ kind: m[1].trim(), count: Number(m[2]), longestMs: m[3] ? Number(m[3]) : null }));
  const conns = /New connections\s+([^\n]+)/.exec(text)?.[1] ?? null;
  return { at: head?.[1] ?? null, edits: head ? Number(head[2]) : null, device, deviceKind: device?.split(" · ")[0] ?? null, realtime: /realtime (\w+)/.exec(device ?? "")?.[1] ?? null, config, groups, rows, stalls, connections: conns };
}

/** Markdown latency report → summary numbers and stage table. */
export function parseLatency(text) {
  const chat = /- Chat: "([^"]*)" \(([^)]+)\), (\d+) turns, (\d+) with timings/.exec(text);
  const summary = {};
  for (const m of text.matchAll(/^- ([^:\n]+): median ([\d.]+ m?s), max ([\d.]+ m?s)/gm)) summary[m[1].trim()] = { median: toMs(m[2]), max: toMs(m[3]) };
  const stages = [];
  for (const m of text.matchAll(/^\| ([^|]+?) \| (\d+) \| ([\d.]+ m?s) \| ([\d.]+ m?s) \| ([^|]+?) \|$/gm)) stages.push({ label: m[1].trim(), turns: Number(m[2]), median: toMs(m[3]), max: toMs(m[4]), share: m[5].trim() });
  const models = [...new Set([...text.matchAll(/^- (claude|codex|antigravity|gemini)[^\n]*?· ([\w.-]+)/gm)].map((m) => `${m[1]} ${m[2]}`))];
  const realtime = /realtime push is connected/.test(text);
  const poll = /polls the thread every (\d+) ms while a reply is running/.exec(text)?.[1];
  return { chat: chat?.[1] ?? null, chatId: chat?.[2] ?? null, turns: chat ? Number(chat[3]) : null, summary, stages, models, realtime, devicePollMs: poll ? Number(poll) : null };
}

export function toMs(s) {
  const m = /([\d.]+) (m?s)/.exec(s);
  return m ? (m[2] === "s" ? Number(m[1]) * 1000 : Number(m[1])) : null;
}

/** Ranks stages by their share of the wait; adds owner/lever from stages.json. */
export function hotspots(kind, parsed) {
  if (kind === "sync") {
    const g = parsed.groups.find((x) => x.n > 0)?.label ?? "All edits";
    const order = ["Scheduled wait", "Timer late", "Read local queue", "Encode upload", "HTTP → headers", "Body + JSON", "Apply to storage", "Storage → ink painted"];
    return order.map((label) => ({ label, group: g, avg: parsed.rows[label]?.[g]?.avg ?? null, max: parsed.rows[label]?.[g]?.max ?? null, ...STAGES.sync[label] }))
      .filter((x) => x.avg !== null).sort((a, b) => b.avg - a.avg).slice(0, 4);
  }
  // Only stages on the way to what the turn waits for: "after" (speaking it) and "beside" ones don't add to the wait.
  const stages = (kind === "latency" ? parsed.stages.filter((x) => /%/.test(x.share) && x.label !== "Speak the reply") : (parsed.stages ?? []).filter((x) => x.onPath !== false));
  const weight = (x) => (x.share && /%/.test(x.share) ? parseFloat(x.share) * 1e6 : 0) + (x.median ?? x.ms ?? 0);
  return [...stages].sort((a, b) => weight(b) - weight(a)).slice(0, 5).map((s) => ({ ...s, ...(STAGES.chat[s.label] ?? { owner: "(not in stages.json: add it)" }) }));
}

/** Compares two parsed reports of the same kind: the headline numbers' change. */
export function compareReports(kind, prev, cur) {
  const out = [];
  const pct = (a, b) => (a ? Math.round(((b - a) / a) * 100) : null);
  if (kind === "sync") {
    for (const label of ["Request total", "Sent edit age at ack", "Received edit age", "Scheduled wait", "HTTP → headers"]) {
      for (const g of ["Sent edits", "Received edits"]) {
        const a = prev.rows?.[label]?.[g]?.avg;
        const b = cur.rows?.[label]?.[g]?.avg;
        if (a != null && b != null) out.push({ metric: `${label} (${g}, avg)`, before: a, after: b, change: pct(a, b) });
      }
    }
  } else if (kind === "latency") {
    for (const k of Object.keys(cur.summary)) if (prev.summary?.[k]) out.push({ metric: `${k} (median)`, before: prev.summary[k].median, after: cur.summary[k].median, change: pct(prev.summary[k].median, cur.summary[k].median) });
  } else if (kind === "job") {
    for (const k of ["firstWords", "total"]) if (prev[k] && cur[k]) out.push({ metric: k, before: prev[k], after: cur[k], change: pct(prev[k], cur[k]) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

async function parseJob(text) {
  const j = JSON.parse(text);
  process.removeAllListeners("warning");
  const { timeline } = await import(path.join(REPO, "src/lib/chat-trace.ts"));
  const tl = timeline(j.trace ?? {}, {}, 0);
  const t = j.trace ?? {};
  const skew = [];
  if (t["bridge.claimed"] !== undefined && t["client.sent"] !== undefined && t["bridge.claimed"] < t["client.sent"]) skew.push(`bridge.claimed is ${t["client.sent"] - t["bridge.claimed"]} ms before client.sent: the clocks disagree (the report aligns them from round trips; a raw job trace doesn't)`);
  return { jobId: j.jobId, agent: j.agent, model: j.options?.model, effort: j.options?.effort, status: j.status, stages: tl.stages.map((s) => ({ label: s.label, ms: s.ms, onPath: s.onPath })), firstWords: tl.firstWords ?? (t["bridge.first_text"] && t["client.sent"] ? t["bridge.first_text"] - t["client.sent"] : null), total: tl.total, skew };
}

function saveAndPrevious(kind, parsed, label, save) {
  const dir = path.join(REPORTS, kind);
  mkdirSync(dir, { recursive: true });
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  // The previous report from the same device (sync) or the same model (latency/job).
  const key = kind === "sync" ? parsed.deviceKind : kind === "latency" ? parsed.models.join(",") : `${parsed.agent} ${parsed.model}`;
  let prev = null;
  for (const f of [...files].reverse()) {
    const r = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
    if (r.key === key) { prev = r; break; }
  }
  let saved = null;
  if (save) {
    saved = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(saved, JSON.stringify({ key, label: label ?? null, savedAt: new Date().toISOString(), parsed }, null, 1));
  }
  return { prev, saved, key };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs();
  if (a.history) {
    const dir = path.join(REPORTS, String(a.history));
    const rows = existsSync(dir) ? readdirSync(dir).sort().map((f) => { const r = JSON.parse(readFileSync(path.join(dir, f), "utf8")); return { file: f, key: r.key, label: r.label, savedAt: r.savedAt }; }) : [];
    emit({ ok: true, history: rows });
    process.exit(0);
  }
  const text = a.file ? readFileSync(String(a.file), "utf8") : readFileSync(0, "utf8");
  const kind = detect(text);
  if (kind === "unknown") {
    emit({ ok: false, kind, needsUser: ["Not a report I know: expected 'padSync sync stats …' (Settings → Troubleshooting → Copy stats), '# padSync chat latency report' (chat menu → Copy latency report), a job trace JSON, or a Pencil recording."] });
    process.exit(1);
  }
  if (kind === "pencil") {
    const rec = JSON.parse(text);
    emit({ ok: true, kind, recording: { id: rec.id, label: rec.label, source: rec.source, events: rec.events?.length, sections: rec.sections?.length }, next: ["Save it to a file, then: node .claude/skills/ink-bug/scripts/ink-repro.mjs new <slug> --from <file> --symptom \"…\" (the ink-bug skill)"] });
    process.exit(0);
  }
  const parsed = kind === "sync" ? parseSync(text) : kind === "latency" ? parseLatency(text) : await parseJob(text);
  const { prev, saved, key } = saveAndPrevious(kind, parsed, a.label, !a["no-save"]);
  const hot = hotspots(kind, parsed);
  const notes = [];
  if (kind === "sync") {
    if (parsed.realtime && parsed.realtime !== "live") notes.push(`Realtime is "${parsed.realtime}", not live: edits fall back to polling (effective poll ${parsed.config.effective_poll ?? "?"} ms).`);
    const longStall = parsed.stalls.find((s) => (s.longestMs ?? 0) > 500);
    if (longStall) notes.push(`Main-thread stalls up to ${longStall.longestMs} ms (${longStall.kind}): input freezes come from here, not the network.`);
    if (parsed.groups.find((g) => g.label === "Received edits")?.n === 0 && parsed.deviceKind === "ipad") notes.push("No received edits on the iPad: this report measures sending only (ink flows iPad → Mac).");
  }
  if (kind === "latency" && !parsed.realtime) notes.push("Realtime push wasn't connected: the reply reached the device by polling.");
  if (kind === "job") notes.push(...parsed.skew);
  emit({
    ok: true,
    kind,
    key,
    headline: kind === "sync" ? { device: parsed.device, edits: parsed.edits, config: parsed.config } : kind === "latency" ? { chat: parsed.chat, turns: parsed.turns, summary: parsed.summary, models: parsed.models } : { agent: parsed.agent, model: parsed.model, firstWords: parsed.firstWords, total: parsed.total },
    hotspots: hot,
    notes,
    comparedWith: prev ? { savedAt: prev.savedAt, label: prev.label, changes: compareReports(kind, prev.parsed, parsed) } : null,
    saved,
    next: ["Explain the top hotspot with its owner file; change the lever; ask the user for a new report after shipping and run this again to see the change"],
  });
}
