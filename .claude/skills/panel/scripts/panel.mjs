#!/usr/bin/env node
// Multi-model reviews the way the user asks for them ("have 6.2 astra high, neon 4 medium and 3 6.1 sol
// high review the UI, with real screenshots, then collate").
//
//   node .claude/skills/panel/scripts/panel.mjs resolve "6.2 astra high, neon 4 medium, 3x 6.1 sol high"
//   node .claude/skills/panel/scripts/panel.mjs brief --topic "the library page" --scope ipad,mac [--kind ui|code|plan]
//        [--screens library,notebook] [--files src/components/Library.tsx,…] [--out <dir>]
//   node .claude/skills/panel/scripts/panel.mjs collate <dir> [--kind ui]
//
// resolve → delegate_task targets. brief → one Markdown brief per reviewer in <dir>, each telling it
// where to write its findings JSON. collate → merges <dir>/*.findings.json into one ranked list, drops UI
// findings without a real screenshot, and counts how many reviewers agree.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit, parseArgs, REPO } from "../../_lib/padsync.mjs";
import { collate, deviceRoles, resolveRoster } from "./panel-lib.mjs";

// ---------------------------------------------------------------------------------------------

const NON_NEGOTIABLE = [
  "The iPad's full-screen drawing experience (no top bar; paper edge to edge).",
  "The iPad's tool and prompt circles, finger gestures and hold-to-lasso: they were tuned on the device; don't propose replacing them with toolbars.",
  "Native smoothness: nothing that drops frames while writing, scrolling or zooming.",
];

function briefText({ topic, scope, kind, screens, files, reviewer, findingsPath, shotsDir }) {
  const philosophy = readFileSync(path.join(REPO, "docs/developer/00-philosophy.md"), "utf8");
  const shotCmd = `node .claude/skills/screenshot-tour/scripts/screenshot-tour.mjs --screens ${screens.length ? screens.join(",") : "<screens>"} --devices ${scope.map((s) => (s === "ipad" ? "ipad-sim" : s === "iphone" ? "iphone-sim" : s)).join(",")} --out ${shotsDir}`;
  return `# Review brief: ${topic}

You are **${reviewer.label}**, one of several independent reviewers. Work alone; don't read other reviewers' output.
Repository: ${REPO}. Read-only: **don't edit, commit or push anything.**

## What padSync is and who uses which device

The user studies with an iPad (main annotation device, Apple Pencil), a Mac (manages the app and talks to the AI) and an iPhone (cards and capture). Judge every suggestion against the device it belongs on — earlier reviews that looked only at the web app were wrong.

${deviceRoles(philosophy, scope)}

## Must not change

${NON_NEGOTIABLE.map((x) => `- ${x}`).join("\n")}

## Scope

- Topic: ${topic}
- Devices: ${scope.join(", ")}
${screens.length ? `- Screens: ${screens.join(", ")}\n` : ""}${files.length ? `- Start from: ${files.map((f) => `\`${f}\``).join(", ")}\n` : ""}- Kind: ${kind === "ui" ? "UI and workflow review" : kind === "code" ? "code review (bugs, simplifications, performance)" : "plan review (gaps, risks, ordering)"}

${kind === "ui" ? `## Screenshots are required

Take real screenshots of what you review; findings without one are discarded.

\`\`\`bash
${shotCmd}
\`\`\`

(or \`xcrun simctl io booted screenshot <file>\` for a simulator you drive yourself). Save them under \`${shotsDir}\` and cite the file path in each finding. Look at the images before writing about them.
` : ""}
## Output

Write **only** this JSON to \`${findingsPath}\`:

\`\`\`json
{ "reviewer": "${reviewer.label}", "findings": [
  { "screen": "library", "device": "ipad", "severity": "critical|high|medium|low|nit",
    "finding": "what is wrong, concretely", "why": "which user need or priority (philosophy) it hurts",
    "suggestion": "the change, specific enough to implement",${kind === "ui" ? `\n    "screenshot": "${shotsDir}/<file>.png",` : `\n    "file": "path:line",`}
    "effort": "S|M|L" } ] }
\`\`\`

Then reply with one line: the path and the number of findings. At most 25 findings; best first.
`;
}

const a = parseArgs();
const [cmd, arg] = a._;
if (cmd === "resolve") {
  const r = resolveRoster(arg ?? a.models ?? "");
  emit({ ok: r.unknown.length === 0, ...r, delegateTargets: r.reviewers.flatMap((x) => Array.from({ length: x.n }, (_, i) => ({ name: `${x.label}${x.n > 1 ? ` #${i + 1}` : ""}`, target: { providerInstanceId: x.providerInstanceId, model: x.model, options: x.options } }))), needsUser: r.unknown.length ? [`Unknown reviewer name(s): ${r.unknown.join(", ")}. Check orchestrator_capabilities, then add an alias to .claude/skills/panel/roster.json.`] : [] });
} else if (cmd === "brief") {
  const list = (k) => String(a[k] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const scope = list("scope").length ? list("scope") : ["ipad", "mac"];
  const kind = a.kind ?? "ui";
  const out = path.resolve(a.out ?? path.join(os.tmpdir(), "padsync-panel", `${String(a.topic ?? "review").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${Date.now()}`));
  const shotsDir = path.join(out, "shots");
  mkdirSync(shotsDir, { recursive: true });
  const r = resolveRoster(a.models ?? "6.2 astra high, neon 4 medium, 6.1 sol high");
  const briefs = [];
  for (const rv of r.reviewers) for (let i = 0; i < rv.n; i++) {
    const slug = `${rv.id}${rv.n > 1 ? `-${i + 1}` : ""}`;
    const findingsPath = path.join(out, `${slug}.findings.json`);
    const file = path.join(out, `${slug}.brief.md`);
    writeFileSync(file, briefText({ topic: a.topic ?? "the app", scope, kind, screens: list("screens"), files: list("files"), reviewer: { ...rv, label: `${rv.label}${rv.n > 1 ? ` #${i + 1}` : ""}` }, findingsPath, shotsDir }));
    briefs.push({ reviewer: rv.label, brief: file, findings: findingsPath, target: { providerInstanceId: rv.providerInstanceId, model: rv.model, options: rv.options } });
  }
  emit({ ok: true, dir: out, briefs, next: ["For each brief: delegate_task with its target and the prompt \"Read <brief> and follow it exactly.\"", `When all are back: node .claude/skills/panel/scripts/panel.mjs collate ${out} --kind ${kind}`] });
} else if (cmd === "collate") {
  const dir = path.resolve(arg ?? ".");
  const files = readdirSync(dir).filter((f) => f.endsWith(".findings.json")).map((f) => {
    try { return JSON.parse(readFileSync(path.join(dir, f), "utf8")); } catch (e) { return { reviewer: f, findings: [], error: e.message }; }
  });
  const res = collate(files, { kind: a.kind ?? "ui" });
  const md = [
    `# Panel review: ${res.reviewers.length} reviewers, ${res.ranked.length} findings${res.dropped.length ? ` (${res.dropped.length} dropped: no screenshot)` : ""}`,
    "",
    ...res.ranked.map((c, i) => `${i + 1}. **[${c.severity}] ${c.screen ?? "?"} (${c.device ?? "?"})**: ${c.finding}${c.agree > 1 ? ` _(${c.agree} reviewers: ${c.reviewers.join(", ")})_` : ` _(${c.reviewers[0]})_`}\n   - ${c.suggestions.join("\n   - ")}${c.screenshots.length ? `\n   - Screenshots: ${c.screenshots.map((s) => `\`${s}\``).join(", ")}` : ""}`),
  ].join("\n");
  writeFileSync(path.join(dir, "collated.md"), md);
  emit({ ok: true, collated: path.join(dir, "collated.md"), top: res.ranked.slice(0, 10).map((c) => ({ severity: c.severity, screen: c.screen, agree: c.agree, finding: c.finding })), dropped: res.dropped, errors: files.filter((f) => f.error).map((f) => `${f.reviewer}: ${f.error}`) });
} else {
  console.error("usage: panel.mjs resolve \"<names>\" | brief --topic … --scope ipad,mac [--models …] | collate <dir>");
  process.exit(2);
}
