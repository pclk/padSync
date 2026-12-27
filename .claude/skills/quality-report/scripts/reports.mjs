import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayOf, home, lanes } from "./history.mjs";
import { coverage } from "../../ux-audit/scripts/collect.mjs";

const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
const today = () => dayOf(Date.now());
function validate(day) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day)
    throw Error("Expected YYYY-MM-DD");
}
const short = (s) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 175);
const link = (title, file) => (existsSync(file) ? `[${title}](<${file}>)` : title);
function write(dir, day, name, lines) {
  mkdirSync(join(dir, day), { recursive: true, mode: 0o700 });
  const path = join(dir, day, name + ".md");
  writeFileSync(path, lines.join("\n") + "\n", { mode: 0o600 });
  return path;
}
function runs(db, start, end) {
  return db
    .prepare("SELECT * FROM runs WHERE day>=? AND day<=? ORDER BY day,started")
    .all(start, end)
    .map((r) => ({ ...r, evidence: JSON.parse(r.evidence) ?? {}, review: JSON.parse(r.review) }));
}
function actions(db, start, end) {
  return db
    .prepare(
      `SELECT a.*,r.day,r.dir FROM actions a JOIN runs r ON a.run=r.id
    WHERE day>=? AND day<=? ORDER BY r.started,a.id`,
    )
    .all(start, end);
}
const closed = (a) => ["resolved", "verified"].includes(a.outcome);
const fix = (a) => `${link(a.key, join(a.dir, a.proof))} · ${a.revision.slice(0, 9)} · ${short(a.shipping)}`;

// Reconstruct state as of the requested day. A verified external fix is a
// closure event. It does not add a sighting or rewrite yesterday's report.
function remaining(db, day) {
  return db
    .prepare(
      `WITH events AS (
    SELECT o.key,o.state,r.started,r.day,r.dir,o.title,r.review FROM observations o JOIN runs r ON r.id=o.run WHERE r.day<=?
    UNION ALL SELECT a.key,'resolved',r.started,r.day,r.dir,NULL,NULL FROM actions a JOIN runs r ON r.id=a.run
      WHERE a.outcome='verified' AND r.day<=?
  ), ranked AS (
    SELECT *,row_number() OVER (PARTITION BY key ORDER BY started DESC) pos,
      min(day) OVER (PARTITION BY key) firstSeen FROM events
  ) SELECT * FROM ranked WHERE pos=1 AND state NOT IN ('resolved','rejected')`,
    )
    .all(day, day)
    .map((row) => ({ ...row, ...JSON.parse(row.review).findings.find((f) => f.key === row.key) }))
    .sort(
      (a, b) =>
        ["high", "medium", "low"].indexOf(a.severity) - ["high", "medium", "low"].indexOf(b.severity) ||
        a.firstSeen.localeCompare(b.firstSeen),
    );
}

function readLocal(dir, name) {
  try {
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  } catch {
    return null;
  }
}
// Include spend from failed arms. Prefer the ledger, then legacy step outputs.
// Missing accounting stays unknown, never a zero-token win.
export function tokenCount(run) {
  const usage = run.evidence.usage;
  if (Number.isFinite(usage?.A) && Number.isFinite(usage?.B)) return usage.A + usage.B;
  const arms = readLocal(run.dir, "usage.json")?.arms;
  const steps = arms
    ? Object.values(arms).flatMap((a) => Object.values(a.steps))
    : ["A", "B"]
        .flatMap((arm) =>
          ["process", "pages"].map((step) => readLocal(run.dir, arm + "/result-" + step + ".json")?.tokenUsage),
        )
        .filter(Boolean);
  if (!steps.length || steps.some((s) => s.calls !== s.reported || !Number.isSafeInteger(s.input + s.output)))
    return null;
  return steps.reduce((n, s) => n + s.input + s.output, 0);
}

function describe(r) {
  const e = r.evidence,
    info = [];
  if (e.shots) {
    // A night is judged by the captures planned then, not by ones added since.
    const c = e.expected === undefined ? coverage(e.shots) : e;
    info.push(`${c.captured}/${c.expected} captures, ${c.unique} distinct, ${c.missing.length} missing`);
  }
  if (r.phase !== "complete") {
    const errors = [...new Set((e.failures ?? []).map((s) => s.split(" · /")[0]))];
    info.push(
      short(
        errors.join(", ") || (e.missing?.length ? "Missing " + e.missing.join(", ") : e.summary || "Awaiting evidence"),
      ),
    );
    if (r.lane === "learning-eval") {
      const tokens = tokenCount(r);
      if (tokens !== null) info.push(tokens.toLocaleString("en-US") + " measured tokens");
    }
    if (existsSync(join(r.dir, "diagnosis.md"))) info.push(link("Diagnosis", join(r.dir, "diagnosis.md")));
  } else if (e.focus) {
    const f = e.focus;
    info.push(`${f.key} · ${f.measured ?? "unmeasured"} / ${f.target} ms · ${f.status}`);
  } else if (r.review?.scores) info.push(e.course + " · " + e.trial + " · " + r.review.scores.summary);
  else if (e.metrics?.length)
    info.push(e.metrics.length + " actions · " + e.metrics.filter((m) => m.overBudget).length + " over target");
  else if (e.readings?.length) info.push(e.readings[0].name + " · " + e.readings[0].value + " " + e.readings[0].unit);
  else if (!info.length) info.push(short(e.summary));
  if (e.plan?.reason) info.push(e.plan.requested + " skipped · " + e.plan.reason);
  if (e.recoveries?.length) info.push(e.recoveries.filter((x) => x.recovered).length + " recovered steps");
  return info.filter(Boolean).join(" · ");
}

export function auditStatus(db, day = today()) {
  validate(day);
  const rows = runs(db, day, day);
  const checks = lanes.map((lane) => {
    const r = rows.find((row) => row.lane === lane);
    return { lane, phase: r?.phase ?? "missing", detail: r ? describe(r) : "No run recorded", dir: r?.dir };
  });
  const missing = checks.filter((c) => c.phase !== "complete").map((c) => c.lane);
  return { day, checks, missing, complete: lanes.length - missing.length, healthy: missing.length === 0 };
}

export function report(db, day = today(), dir = home()) {
  const status = auditStatus(db, day);
  const rows = runs(db, day, day),
    changes = actions(db, day, day);
  const open = remaining(db, day);
  const lines = [
    `# padSync · ${day} KST`,
    "",
    `**${status.complete}/${lanes.length} complete · ${open.length} outstanding · ${changes.filter(closed).length} verified fixes**`,
  ];
  const section = (heading, items, cap = 5) => {
    if (!items.length) return;
    lines.push("", `## ${heading} · ${items.length}`, ...items.slice(0, cap).map((s) => "- " + s));
    if (items.length > cap) lines.push(`- ${items.length - cap} more in the detailed report`);
  };
  const decisions = [],
    confirmed = [],
    other = [];
  const detail = ["# Audit details · " + day, ""];
  // Recovery and independent verification are separate. A shipped patch alone
  // never closes a finding or changes the audit completion count.
  const repairs = db.prepare(`SELECT j.*,r.lane,r.day FROM repair_jobs j JOIN runs r ON r.id=j.run
    WHERE j.state NOT IN ('watching','stopped') AND (j.state!='done' OR j.failed IS NOT NULL OR j.deliveries>0)
    ORDER BY j.updated DESC`).all()
    .filter((j) => dayOf(j.updated) === day || (day === today() && j.state !== "done"))
    .map((j) => [j.day, j.lane, j.state, j.sha?.slice(0, 8), short(j.note)].filter(Boolean).join(" · "));
  section("Repair recovery", repairs);
  if (repairs.length) detail.push("## Repair recovery", ...repairs.map((s) => "- " + s), "", "## Findings");
  for (const f of open) {
    const title = link(short(f.title), join(f.dir, f.proof));
    const age = days(f.firstSeen, day);
    const line = `${f.severity} · ${title} · ${age ? age + "d open" : "new"}`;
    if (f.requiresDecision || f.kind === "decision") decisions.push(line);
    else if ((!age || (f.state === "recurred" && f.day === day)) && f.reproduced && f.independent) confirmed.push(line);
    else other.push(line);
    detail.push(`- ${f.key} · ${f.state} · ${line} · last seen ${f.day}`);
  }
  section("Needs your decision", decisions);
  section("New or recurring confirmed problems", confirmed);
  section("Fixed and independently verified", changes.filter(closed).map(fix));
  section(
    "Incomplete audits",
    status.checks.filter((r) => r.phase !== "complete").map((r) => `${r.lane} · ${r.phase} · ${r.detail}`),
  );
  section(
    "Completed audits",
    status.checks.filter((r) => r.phase === "complete").map((r) => r.lane + " · " + r.detail),
  );
  section(
    "Unsuccessful repairs",
    changes.filter((a) => !closed(a)).map((a) => a.key + " · " + short(a.reason)),
  );
  const sustained = [];
  for (const r of rows) {
    const e = r.evidence;
    detail.push(
      "",
      "## " + r.lane + " · " + r.phase + " · " + r.revision.slice(0, 9),
      link("Evidence", r.dir),
      e.summary ?? "",
      r.review?.summary ?? "",
    );
    for (const recovery of e.recoveries ?? [])
      detail.push(
        "- " +
          link(recovery.label, join(r.dir, recovery.initial)) +
          " · " +
          (recovery.recovered ? "recovered" : "failed again"),
      );
    for (const check of r.review?.rechecks ?? []) detail.push(`- ${check.key} · ${check.outcome} · ${check.reason}`);
    for (const m of [...(e.metrics ?? []), ...(e.readings ?? [])]) {
      const value = `${m.name} · ${m.before == null ? "" : m.before + " → "}${m.ms ?? m.value} ${m.unit ?? "ms"}${m.target == null ? "" : " · target " + m.target}`;
      if (m.persistent) sustained.push(value);
      detail.push("- " + value + (m.regressed ? " · regression" : "") + (m.persistent ? " · persistent miss" : ""));
    }
  }
  section("Over target on three comparable runs", sustained);
  section("Other open findings", other, 3);
  const details = write(dir, day, "details", detail);
  lines.push("", link("All findings, measurements and evidence", details));
  const week = new Date(day).getUTCDay() === 0 ? weekly(db, day, dir).path : undefined;
  if (week) lines.push("", link("Weekly review", week));
  return { ...status, path: write(dir, day, "morning", lines), details, week, outstanding: open.length };
}

export function weekly(db, day = today(), dir = home()) {
  validate(day);
  const start = new Date(Date.parse(day) - 6 * 86400000).toISOString().slice(0, 10);
  const rows = runs(db, start, day);
  const first = db.prepare("SELECT min(day) AS day FROM runs WHERE day<=?").get(day).day;
  const nights = first ? Math.min(7, days(first, day) + 1) : 0;
  const lines = [
    `# Weekly quality review · ${start} – ${day} KST`,
    "",
    `${nights} monitored night${nights === 1 ? "" : "s"}. Only complete audits count toward repair eligibility.`,
  ];
  for (const lane of lanes) {
    const group = rows.filter((r) => r.lane === lane);
    const count = (phase) => group.filter((r) => r.phase === phase).length;
    lines.push(
      `- ${lane} · ${count("complete")}/${nights} complete · ${count("partial")} partial · ${count("failed")} failed · ${nights - group.length} missing · ${group.length - count("complete") - count("partial") - count("failed")} unfinished or skipped`,
    );
  }
  const changes = actions(db, start, day),
    open = remaining(db, day);
  lines.push("", `## Repairs · ${changes.filter(closed).length} verified · ${open.length} open`);
  for (const a of changes)
    lines.push("- " + a.day + " · " + (closed(a) ? fix(a) : a.key + " · " + a.outcome + " · " + short(a.reason)));
  const repeats = db
    .prepare(
      `SELECT o.key,count(distinct day) n FROM observations o JOIN runs r ON r.id=o.run
    WHERE day>=? AND day<=? GROUP BY o.key HAVING n>1 OR max(o.state='recurred') ORDER BY n DESC`,
    )
    .all(start, day);
  lines.push("", "## Repeated findings · " + repeats.length, ...repeats.map((f) => `- ${f.key} · ${f.n} nights`));
  const series = new Map();
  const lessons = rows.filter((r) => r.lane === "learning-eval");
  const tokens = lessons.map(tokenCount);
  const scores = [];
  for (const r of rows.filter((r) => r.phase === "complete")) {
    const e = r.evidence;
    for (const m of [...(e.metrics ?? []), ...(e.readings ?? [])]) {
      if ((m.values ?? m.samples ?? []).length < 5) continue;
      const key = JSON.stringify([m.name, m.unit ?? "ms", m.values ? e.env : null]);
      if (!series.has(key)) series.set(key, []);
      series.get(key).push({ day: r.day, value: m.ms ?? m.value, persistent: m.persistent });
    }
    if (r.review?.scores) scores.push(`- ${r.day} · ${e.course} · ${e.trial} · ${r.review.scores.summary}`);
  }
  lines.push("", "## Performance on matching workloads");
  let pairs = 0;
  for (const [key, values] of series) {
    if (values.length < 2) continue;
    const [name, unit] = JSON.parse(key),
      a = values[0],
      b = values.at(-1);
    lines.push(
      `- ${name} · ${a.day} ${a.value} → ${b.day} ${b.value} ${unit}${b.persistent ? " · persistent miss" : ""}`,
    );
    pairs++;
  }
  if (!pairs) lines.push("No comparable pairs yet.");
  lines.push(
    "",
    "## Learning quality",
    `${tokens.reduce((n, t) => n + (t ?? 0), 0).toLocaleString("en-US")} measured pipeline tokens · ${tokens.filter((t) => t === null).length} runs without usable accounting. Includes failed attempts with recorded usage.`,
    ...(scores.length ? scores : ["No scored pairs."]),
  );
  return { path: write(dir, day, "weekly", lines), start, day, nights };
}
