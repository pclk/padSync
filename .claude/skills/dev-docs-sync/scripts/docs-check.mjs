#!/usr/bin/env node
// Keeps the developer guide (docs/developer, served at /doc) in step with the code.
//
//   node .claude/skills/dev-docs-sync/scripts/docs-check.mjs check            # terms and code references
//   node .claude/skills/dev-docs-sync/scripts/docs-check.mjs map [--base ref]  # which chapters a change touches
//
// check: every [[key]] / [[shown|key]] has a terms.json entry (the build fails otherwise), entries are
//        complete, unused entries, and backticked repo paths in the chapters that no longer exist.
// map:   for each changed file, the chapters that mention it (or its module name), plus the chapter
//        that owns its area when none does — the places to update.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { emit, git, parseArgs, REPO } from "../../_lib/padsync.mjs";

const DIR = path.join(REPO, "docs/developer");

/** Which chapter owns which part of the tree, for files no chapter mentions yet. */
export const AREAS = [
  [/^src\/(lib\/sync|lib\/sync-|lib\/store|lib\/db)|^worker\/src\/(room|core|schema)/, "03-sync.md"],
  [/^src\/(ink|components\/.*(Ink|Pencil|Lasso|Section|Notebook))/, "05-ink-and-editor.md"],
  [/^src\//, "04-web-app.md"],
  [/^ios\//, "06-ios.md"],
  [/^mac\/|^src\/lib\/mac-app\.ts$/, "06-mac-app.md"],
  [/^worker\//, "07-worker.md"],
  [/^bridge\/(pipeline|compose|judge|report|page-tree|sources|practice|pairs)/, "10-courses-and-pipeline.md"],
  [/^bridge\/(harness|speech|room)|^src\/(components\/chat|lib\/chat)/, "09-chat-and-voice.md"],
  [/^bridge\//, "08-bridge.md"],
  [/^src\/(lib\/(cards|fsrs|study|exam|daily)|components\/cards)/, "11-studying.md"],
  [/^(scripts|tests|\.github)\//, "12-testing-and-operations.md"],
];

/** Pure (tested): term usage in chapter texts vs the terms table. */
export function checkTerms(chapters, terms) {
  const TERM = /\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g;
  const used = new Map();
  for (const [file, text] of Object.entries(chapters)) {
    // Terms inside code spans and fences are literal text (guide.ts skips them too).
    const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const m of prose.matchAll(TERM)) {
      const key = (m[2] ?? m[1]).trim();
      if (!used.has(key)) used.set(key, new Set());
      used.get(key).add(file);
    }
  }
  const unknown = [...used].filter(([k]) => !terms[k]).map(([k, files]) => ({ key: k, in: [...files] }));
  const incomplete = Object.entries(terms).filter(([, v]) => !v.term || !v.tip).map(([k]) => k);
  const unused = Object.keys(terms).filter((k) => !used.has(k));
  return { unknown, incomplete, unused, used: used.size };
}

/** Pure (tested): backticked repo-looking paths in a text. */
export function pathRefs(text) {
  return [...new Set([...text.matchAll(/`((?:src|ios|mac|worker|bridge|scripts|tests|docs|\.github)\/[A-Za-z0-9_./@-]+)`/g)].map((m) => m[1].replace(/[.,:;]$/, "")))];
}

const chapters = () => Object.fromEntries(readdirSync(DIR).filter((f) => /^\d\d-.*\.md$/.test(f)).sort().map((f) => [f, readFileSync(path.join(DIR, f), "utf8")]));

const isMain = import.meta.url === `file://${process.argv[1]}`;
const a = parseArgs();
const [cmd] = a._;
if (!isMain) { /* imported by tests */ } else if (cmd === "check") {
  const ch = chapters();
  const terms = JSON.parse(readFileSync(path.join(DIR, "terms.json"), "utf8"));
  const t = checkTerms(ch, terms);
  const stale = [];
  for (const [file, text] of Object.entries(ch)) {
    for (const p of pathRefs(text)) {
      // Globs and placeholders ("ios/Packages/*/Tests", "<id>") aren't paths to check.
      if (/[*<>{}]/.test(p)) continue;
      if (existsSync(path.join(REPO, p))) continue;
      // History that says the path is gone ("… was removed") is right to name it.
      const i = text.indexOf(`\`${p}\``);
      const around = text.slice(Math.max(0, i - 250), i + p.length + 250);
      if (/\b(removed|deleted|retired|gone|no longer|was replaced|history before|git history|lives on in)\b/i.test(around)) continue;
      stale.push({ chapter: file, path: p });
    }
  }
  emit({
    ok: t.unknown.length === 0 && t.incomplete.length === 0 && stale.length === 0,
    steps: [
      { name: "terms used in chapters exist in terms.json", ok: t.unknown.length === 0, detail: t.unknown.map((u) => `${u.key} (${u.in.join(", ")})`).join("; ") || `${t.used} terms` },
      { name: "terms.json entries complete", ok: t.incomplete.length === 0, detail: t.incomplete.join(", ") },
      { name: "code paths named in chapters exist", ok: stale.length === 0, detail: stale.slice(0, 15).map((s) => `${s.chapter}: ${s.path}`).join("; ") + (stale.length > 15 ? ` (+${stale.length - 15})` : "") },
      { name: "unused terms", ok: "skipped", detail: t.unused.length ? `${t.unused.length}: ${t.unused.slice(0, 12).join(", ")}` : "none" },
    ],
    unknownTerms: t.unknown,
    stalePaths: stale,
    unusedTerms: t.unused,
  });
} else if (cmd === "map") {
  const base = a.base ?? ((await git(["merge-base", "origin/main", "HEAD"])).out || "HEAD");
  const files = a.files
    ? String(a.files).split(",")
    : [...new Set([...(await git(["diff", "--name-only", `${base}...HEAD`])).out.split("\n"), ...(await git(["diff", "--name-only", "HEAD"])).out.split("\n")])].filter((f) => f && !f.startsWith("docs/") && !f.startsWith(".claude/"));
  const ch = chapters();
  const touched = new Map();
  const rows = [];
  for (const f of files) {
    const stem = path.basename(f).replace(/\.(ts|tsx|mjs|swift|py)$/, "");
    const mention = Object.entries(ch).filter(([, t]) => t.includes(f) || (stem.length > 4 && new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t))).map(([c]) => c);
    const owner = AREAS.find(([re]) => re.test(f))?.[1] ?? null;
    const where = mention.length ? mention : owner ? [owner] : [];
    for (const c of where) touched.set(c, [...(touched.get(c) ?? []), f]);
    rows.push({ file: f, mentionedIn: mention, owner });
  }
  emit({
    ok: true,
    base: base.slice(0, 12),
    chapters: [...touched].map(([c, fs]) => ({ chapter: `docs/developer/${c}`, files: fs })),
    files: rows,
    next: touched.size ? ["Read each listed chapter's section on these files; update what the change made untrue (behaviour, names, numbers, commands), add new terms to terms.json, then run check"] : ["No chapter covers these files: no doc change needed unless the change adds a user-visible behaviour or a new concept"],
  });
} else {
  console.error("usage: docs-check.mjs check | map [--base ref] [--files a,b]");
  process.exit(2);
}
