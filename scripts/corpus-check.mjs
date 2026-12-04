#!/usr/bin/env node
// The reference corpus (FT-012), end to end: the structural checks (tests/corpus-fidelity.test.ts),
// then every converted page drawn in Chromium as padSync draws it, checked and screenshotted, then
// the screenshots built into a PDF by the export's own buildPdf and read back.
//
//   node scripts/corpus-check.mjs [--out <dir>] [--no-browser]
//
// In Chromium each page is checked for maths KaTeX couldn't render, pictures that didn't load,
// typed notes running past the page's width, notes cut short (their text overflowing their box),
// and pages that drew nothing. Clean fixtures must have none; degraded ones list theirs. The
// structural report is <out>/report.json, the browser's is <out>/render.json, the pages are
// <out>/pages/*.jpg and the PDF is <out>/corpus.pdf. Exits non-zero when anything clean fails.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { findChrome } from "./two-device/lib.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outArg = args.indexOf("--out");
const out = outArg >= 0 ? path.resolve(args[outArg + 1]) : mkdtempSync(path.join(os.tmpdir(), "padsync-corpus-"));
const browser = !args.includes("--no-browser");
mkdirSync(path.join(out, "pages"), { recursive: true });
const PAGE_WIDTH = 1376;

const vitest = (files, env) => execFileSync("npx", ["vitest", "run", ...files], { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"] });

// 1. Structural checks, with the reports and the drawn pages written out.
const reportFile = path.join(out, "report.json"), renderFile = path.join(out, "pages.html");
let structuralOk = true;
try { vitest(["tests/corpus-fidelity.test.ts"], { CORPUS_REPORT: reportFile, CORPUS_RENDER: renderFile }); } catch { structuralOk = false; }
const manifest = JSON.parse(readFileSync(path.join(root, "tests/fixtures/corpus/manifest.json"), "utf8"));
const degraded = new Map(manifest.fixtures.map((f) => [f.id, !!f.degraded]));
const reports = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : [];
console.log(`\nStructural (${reports.length} fixtures):`);
for (const r of reports) {
  console.log(`  ${r.passed ? "✓" : degraded.get(r.fixtureId) ? "•" : "✗"} ${r.fixtureId}${r.missingByPage.length ? `: ${r.missingByPage.length} missing` : ""}`);
  for (const m of r.missingByPage) console.log(`      page ${m.pageIndex + 1} · ${m.kind} · ${m.expected} — ${m.detail}`);
}

if (!browser) {
  console.log(`\nReports in ${out}`);
  process.exit(structuralOk ? 0 : 1);
}

// 2. Chromium: each page drawn, checked and screenshotted.
const exe = findChrome({
  env: process.env, platform: process.platform, arch: process.arch, home: os.homedir(),
  builtIn: () => chromium.executablePath(), exists: existsSync, list: readdirSync,
});
const b = await chromium.launch({ executablePath: exe, headless: !process.env.HEADED });
const page = await b.newPage({ viewport: { width: PAGE_WIDTH + 80, height: 1000 }, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(renderFile).href);
await page.evaluate(() => document.fonts.ready);
await page.waitForFunction(() => [...document.images].every((i) => i.complete));
// As the export does (PrintNotebook grows a section to fit its notes, PS-027): each sheet as tall as its lowest note.
await page.$$eval("[data-sheet]", (sheets) => {
  for (const sheet of sheets) {
    const top = sheet.getBoundingClientRect().top;
    const lowest = Math.max(0, ...[...sheet.querySelectorAll("[data-note]")].map((n) => n.getBoundingClientRect().bottom - top + 12));
    sheet.style.minHeight = `${Math.max(sheet.offsetHeight, lowest)}px`;
  }
});
const found = await page.$$eval("[data-corpus-page]", (sections, width) => sections.map((s) => {
  const problems = [];
  for (const e of s.querySelectorAll(".katex-error")) problems.push({ kind: "math", detail: `KaTeX couldn't render ${e.getAttribute("title") ?? e.textContent}` });
  for (const img of s.querySelectorAll("img")) if (!img.naturalWidth) problems.push({ kind: "illustration", detail: `picture "${img.alt}" didn't load` });
  const sheet = s.querySelector("[data-sheet]");
  if (sheet) {
    const left = sheet.getBoundingClientRect().left;
    for (const n of sheet.querySelectorAll("[data-note]")) {
      const r = n.getBoundingClientRect();
      if (r.right - left > width + 0.5) problems.push({ kind: "annotation", detail: `note "${n.dataset.note}" reaches ${Math.round(r.right - left)}px, past the ${width}px page` });
      if (n.scrollHeight > n.clientHeight + 1) problems.push({ kind: "annotation", detail: `note "${n.dataset.note}" is cut short` });
    }
  }
  const body = s.cloneNode(true);
  for (const e of body.querySelectorAll("h6, style")) e.remove();
  if (!body.textContent.trim() && !s.querySelector("img, svg polyline, .katex")) problems.push({ kind: "text", detail: "the page drew nothing" });
  // How tall the capture must be: the page, or its lowest note if lower (as the export measures, PS-027).
  const top = s.getBoundingClientRect().top;
  const bottom = Math.max(s.getBoundingClientRect().bottom, ...[...s.querySelectorAll("[data-note]")].map((n) => n.getBoundingClientRect().bottom + 12));
  return { id: s.dataset.corpusPage, degraded: s.dataset.degraded === "true", problems, height: Math.ceil(bottom - top) };
}), PAGE_WIDTH);

const shots = [];
for (const f of found) {
  const el = page.locator(`[data-corpus-page="${f.id}"]`);
  const box = await el.boundingBox();
  const file = path.join(out, "pages", `${f.id.replace(":", "-p")}.jpg`);
  await page.screenshot({ path: file, type: "jpeg", quality: 80, fullPage: true, clip: { x: box.x, y: box.y, width: Math.ceil(box.width), height: Math.max(Math.ceil(box.height), f.height) } });
  const jpg = readFileSync(file);
  // A baseline JPEG's size, from its SOF0 marker, for the PDF's image header.
  let w = 0, h = 0;
  for (let i = 2; i < jpg.length - 8; ) {
    const len = jpg.readUInt16BE(i + 2);
    if (jpg[i + 1] >= 0xc0 && jpg[i + 1] <= 0xc2) { h = jpg.readUInt16BE(i + 5); w = jpg.readUInt16BE(i + 7); break; }
    i += 2 + len;
  }
  shots.push({ page: f.id, file, w, h });
}
await b.close();
writeFileSync(path.join(out, "render.json"), JSON.stringify(found, null, 2));

let renderOk = true;
console.log(`\nDrawn in Chromium (${found.length} pages):`);
for (const f of found) {
  const bad = f.problems.length && !f.degraded;
  if (bad) renderOk = false;
  console.log(`  ${!f.problems.length ? "✓" : f.degraded ? "•" : "✗"} ${f.id}${f.problems.map((p) => `\n      ${p.kind} — ${p.detail}`).join("")}`);
}

// 3. The screenshots through the export's buildPdf, read back: every page, in order.
const shotsFile = path.join(out, "pages", "shots.json");
writeFileSync(shotsFile, JSON.stringify(shots));
let pdfOk = true;
try { vitest(["tests/corpus-export.test.ts"], { CORPUS_SHOTS: shotsFile }); } catch { pdfOk = false; }
console.log(`\nPDF: ${pdfOk ? "✓" : "✗"} ${shots.length} pages → ${path.join(out, "corpus.pdf")}`);

// 4. The reviewer's sheet for generated material (tests/fixtures/corpus/RUBRIC.md).
const rows = [];
for (const f of manifest.fixtures.filter((x) => x.rubric)) {
  const g = JSON.parse(readFileSync(path.join(root, "tests/fixtures/corpus", f.input), "utf8"));
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\n+/g, " ");
  for (const e of g.explanations ?? []) rows.push(`| ${f.id} | Explanation ${cell(e.concept)} | ${cell(e.text)} | ${cell(e.sources.join(", "))} |  |  |  | n/a |  |  |`);
  for (const [i, c] of (g.cards ?? []).entries()) rows.push(`| ${f.id} | Card ${i + 1} | ${cell(c.front)} → ${cell(c.back)} | ${cell(c.sources.join(", "))} |  |  |  |  |  |  |`);
  rows.unshift(`Generated by: ${g.generatedBy ?? "unknown"}\n`);
}
writeFileSync(path.join(out, "rubric.md"), `# Rubric: generated study material\n\nReviewer: ____  Date: ____  (scores 0–2, see tests/fixtures/corpus/RUBRIC.md)\n\n${rows.filter((r) => !r.startsWith("|")).join("\n")}\n| Fixture | Item | Content | Sources | factualAccuracy | mathNotationIntegrity | citationGrounding | cardUsability | missingNuance | Notes |\n|---|---|---|---|---|---|---|---|---|---|\n${rows.filter((r) => r.startsWith("|")).join("\n")}\n`);
console.log(`Rubric sheet: ${path.join(out, "rubric.md")}`);
console.log(`Reports, pages and PDF in ${out}`);
process.exit(structuralOk && renderOk && pdfOk ? 0 : 1);
