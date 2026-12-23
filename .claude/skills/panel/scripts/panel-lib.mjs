// Pure helpers for panel.mjs (tested in tests/agent-skills.test.ts).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const ROSTER = JSON.parse(readFileSync(path.join(HERE, "../roster.json"), "utf8"));

// ---------------------------------------------------------------------------------------------
// Pure helpers (tested).

const norm = (s) => s.toLowerCase().replace(/[\s.\-_]/g, "");

/** "6.2 astra high, neon 4 medium, 3x 6.1 sol high" → [{ id, providerInstanceId, model, options, label, n }] */
export function resolveRoster(spoken, roster = ROSTER) {
  const text = spoken.replace(/\b(extra|x)[\s-]*high\b/gi, "xhigh");
  const out = [];
  const unknown = [];
  const effortRe = new RegExp(`\\b(${roster.efforts.join("|")})\\b`, "ig");
  const find = (part) => {
    const name = norm(part.replace(effortRe, "").replace(/\binstances?\b|\bagents?\b|\bfrom\b|\(|\)/gi, ""));
    const score = (m) => Math.max(0, ...m.aliases.map((al) => (name === norm(al) ? 100 : name.length > 3 && norm(al).length > 3 && name.includes(norm(al)) ? norm(al).length : 0)));
    const candidates = roster.models.filter((m) => score(m) > 0).sort((x, y) => score(y) - score(x));
    // "claude work" vs "claude personal", "codex work" vs personal: the account word decides.
    const work = /work/i.test(part);
    const personal = /personal/i.test(part);
    if (candidates.length > 1 && (work || personal)) return candidates.find((c) => (work ? /work/i.test(c.label) : /personal/i.test(c.label))) ?? candidates[0];
    return candidates[0] ?? null;
  };
  // "6.1 sol high 6.2 sol high": an effort word ends a reviewer.
  const spaced = text.replace(new RegExp(`\\b(${roster.efforts.join("|")})\\b(?=\\s+[^,;+\\s])`, "gi"), "$1,");
  for (const raw of spaced.split(/,|\band\b|\+|;/i).map((s) => s.trim()).filter(Boolean)) {
    // A leading whole number is a count ("3 6.1 sol high", "2 neon 4") when the rest still names a model.
    let n = 1;
    let part = raw;
    const c = /^(\d+)\s*(?:x|×)?\s+(.+)$/i.exec(raw);
    const rest = c && find(c[2]);
    // …unless the number is that model's own version and the rest doesn't repeat it ("4 neon high" is Gemini 4 Neon).
    const isVersion = rest && rest.aliases.some((al) => al.split(/\s+/).includes(c[1])) && !c[2].split(/\s+/).includes(c[1]);
    if (rest && !isVersion) { n = Number(c[1]); part = c[2]; }
    const m = find(part);
    if (!m) { unknown.push(raw); continue; }
    const effort = roster.efforts.find((e) => new RegExp(`\\b${e}\\b`, "i").test(part));
    out.push({ id: m.id, label: m.label, providerInstanceId: m.providerInstanceId, model: m.model, options: { [m.effortOption]: effort ?? m.defaultEffort }, n });
  }
  return { reviewers: out, unknown };
}

/** The sections of the philosophy chapter a brief needs, by device. */
export function deviceRoles(philosophy, scope) {
  const section = (title) => {
    const m = new RegExp(`### ${title}\\n([\\s\\S]*?)(?=\\n### |\\n## |$)`).exec(philosophy);
    if (!m) return "";
    const so = /\*\*So the [^*]+\*\*[\s\S]*$/.exec(m[1]);
    return so ? so[0].trim() : m[1].trim().slice(0, 1200);
  };
  const map = { mac: "Desktop \\(Mac\\)", web: "Desktop \\(Mac\\)", ipad: "iPad", iphone: "iPhone" };
  const parts = [...new Set(scope.map((s) => map[s]).filter(Boolean))].map((t) => section(t)).filter(Boolean);
  const together = /### How the devices work together\n([\s\S]*?)(?=\n## |$)/.exec(philosophy)?.[1].trim() ?? "";
  return [...parts, together.split("\n").slice(0, 8).join("\n")].join("\n\n");
}

const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 3 && !STOP.has(w)));
const STOP = new Set(["this", "that", "with", "when", "from", "should", "there", "which", "their", "would", "could", "about", "page", "screen", "button", "user"]);
const jaccard = (a, b) => { const i = [...a].filter((x) => b.has(x)).length; return i / (a.size + b.size - i || 1); };
const SEV = { critical: 4, high: 3, medium: 2, low: 1, nit: 0 };

/**
 * Reviewer files [{ reviewer, findings: [{ screen, device, finding, severity, screenshot, suggestion }] }] →
 * clusters ranked by severity × agreement. `kind: "ui"` drops findings whose screenshot doesn't exist.
 */
export function collate(files, { kind = "ui", exists = existsSync } = {}) {
  const dropped = [];
  const items = [];
  for (const f of files) {
    for (const x of f.findings ?? []) {
      if (kind === "ui" && (!x.screenshot || !exists(x.screenshot))) { dropped.push({ reviewer: f.reviewer, finding: x.finding, reason: x.screenshot ? `screenshot not found: ${x.screenshot}` : "no screenshot" }); continue; }
      items.push({ ...x, reviewer: f.reviewer, w: words(`${x.finding} ${x.suggestion ?? ""}`) });
    }
  }
  const clusters = [];
  for (const it of items) {
    const c = clusters.find((k) => (k.screen ?? "").toLowerCase() === (it.screen ?? "").toLowerCase() && jaccard(k.w, it.w) >= 0.25);
    if (c) { c.members.push(it); for (const w of it.w) c.w.add(w); }
    else clusters.push({ screen: it.screen, w: new Set(it.w), members: [it] });
  }
  const ranked = clusters.map((c) => {
    const reviewers = [...new Set(c.members.map((m) => m.reviewer))];
    const sev = Math.max(...c.members.map((m) => SEV[String(m.severity).toLowerCase()] ?? 1));
    const lead = [...c.members].sort((a, b) => (SEV[b.severity] ?? 1) - (SEV[a.severity] ?? 1))[0];
    return {
      screen: c.screen, device: lead.device, severity: Object.keys(SEV).find((k) => SEV[k] === sev), agree: reviewers.length, reviewers,
      finding: lead.finding, suggestions: [...new Set(c.members.map((m) => m.suggestion).filter(Boolean))], screenshots: [...new Set(c.members.map((m) => m.screenshot).filter(Boolean))],
      score: sev * 2 + reviewers.length,
    };
  }).sort((a, b) => b.score - a.score);
  return { ranked, dropped, reviewers: files.map((f) => f.reviewer) };
}
