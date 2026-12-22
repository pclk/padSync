#!/usr/bin/env node
// Reproduce an ink bug before fixing it, on the web replay and on the native app, and keep a ledger
// of past ink regressions so a fix can't bring an old one back.
//
//   node .claude/skills/ink-bug/scripts/ink-repro.mjs new <slug> --symptom "strokes hop when the section grows"
//        [--from ~/Downloads/recording.json | --template write|section-grow|zoomed|erase-near-miss|eraser-hit]
//        [--platform web|native|both]
//   node .claude/skills/ink-bug/scripts/ink-repro.mjs web <slug>                       # replay through the real ink engine (vitest)
//   node .claude/skills/ink-bug/scripts/ink-repro.mjs native <slug> [--scenario write|section-grow|lasso-move|erase|open]
//        [--shots 6] [--scale 1]                                                     # native app in a simulator beside a Mac browser
//   node .claude/skills/ink-bug/scripts/ink-repro.mjs both <slug>
//   node .claude/skills/ink-bug/scripts/ink-repro.mjs ledger [--native]               # every past regression, rerun
//
// The native run watches the canvas while it draws: it polls the section's rendered strokes every
// ~40 ms and fails when a stroke that wasn't moved changes its bounds (a hop, shift or resize) or
// vanishes and comes back (a blink), then checks the Mac's store converges. `--scenario open` opens
// many pages instead, and fails when one shows a blank square in its ink.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit, parseArgs, preferIpadProSimulator, REPO, run, wait } from "../../_lib/padsync.mjs";
import { parseLedger, scenarioSteps, stabilityViolations, strokesFromRecording } from "./ink-lib.mjs";

const FIXTURES = path.join(REPO, "tests/fixtures/pencil");
const TESTS = path.join(REPO, "tests/ink-regressions");
const LEDGER = path.join(FIXTURES, "REGRESSIONS.md");
const TEMPLATES = {
  write: "synthetic-words.pencil.json",
  "section-grow": "synthetic-zoomed-two-sections.pencil.json",
  zoomed: "synthetic-zoomed-two-sections.pencil.json",
  "erase-near-miss": "gesture-eraser-near-miss.pencil.json",
  "eraser-hit": "gesture-eraser-hit.pencil.json",
  handwriting: "ipad-handwriting-2026-11-18.pencil.json",
};

// ---------------------------------------------------------------------------------------------
// Pure helpers (tested in tests/agent-skills.test.ts).

// ---------------------------------------------------------------------------------------------

const testFor = (slug) => path.join(TESTS, `${slug}.test.ts`);
const fixtureFor = (slug) => path.join(FIXTURES, `${slug}.pencil.json`);

function testTemplate(slug, symptom) {
  return `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRecording } from "@/ink/recording";
import { runReplay } from "@/ink/replay-harness";
import { parseLedger, scenarioSteps, stabilityViolations, strokesFromRecording } from "./ink-lib.mjs";

// Ink regression: ${symptom}
// Made by .claude/skills/ink-bug/scripts/ink-repro.mjs; listed in tests/fixtures/pencil/REGRESSIONS.md.
// Write the assertion that FAILS while the bug is there (run it, see it fail), then fix the code.

const file = join(import.meta.dirname, "../fixtures/pencil/${slug}.pencil.json");

describe("ink regression: ${slug}", () => {
  const parsed = parseRecording(readFileSync(file, "utf8"));
  if (!parsed.ok) throw new Error(parsed.errors.join("\\n"));
  const report = runReplay(parsed.recording);

  it("replays every stroke", () => {
    expect(report.totals.strokes).toBeGreaterThan(0);
  });

  it("${symptom.replace(/"/g, "'").replace(/\\/g, "")}", () => {
    // report.strokes[i]: points, processed metrics (endGap, length, …), bounds; report.discarded; report.capture.
    // Example: expect(report.strokes.every((s) => s.processed.points > 2)).toBe(true);
    expect.fail("write the assertion that shows the bug, run it red, then fix the code");
  });
});
`;
}

const a = parseArgs();
const [cmd, slug] = a._;

async function webRun(s) {
  if (!existsSync(testFor(s))) return { name: `web ${s}`, ok: false, detail: `no ${path.relative(REPO, testFor(s))}; run "new" first` };
  const r = await run("npx", ["vitest", "run", path.relative(REPO, testFor(s))], { timeout: 10 * 60_000 });
  const out = `${r.stdout}\n${r.stderr}`;
  const failed = out.split("\n").filter((l) => /×|FAIL|AssertionError|expected/i.test(l)).slice(0, 6).map((l) => l.trim());
  return { name: `web ${s}`, ok: r.code === 0, detail: r.code === 0 ? "passes" : failed.join(" | ").slice(0, 900) };
}

async function nativeRun(s, scenario, { shots = 6, scale = 1 } = {}) {
  if (scenario === "open") {
    const r = await run("node", ["scripts/two-device/ink-tiles.mjs"], { timeout: 30 * 60_000 });
    const lines = `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => /^[✓✗]/.test(l));
    return { name: `native ${s} (open)`, ok: r.code === 0, detail: lines.join(" / ") || `exit ${r.code}` };
  }
  const outDir = path.join(os.tmpdir(), "padsync-ink", s, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { recursive: true });
  let steps;
  if (scenario === "fixture") {
    const rec = JSON.parse(readFileSync(fixtureFor(s), "utf8"));
    steps = strokesFromRecording(rec, scale).slice(0, 40).map((x) => ({ draw: x.points }));
  } else steps = scenarioSteps(scenario);
  await preferIpadProSimulator();
  const { harness } = await import(path.join(REPO, "scripts/two-device/native-harness.mjs"));
  const h = await harness();
  const snaps = [];
  const moved = new Map();
  const erased = new Map();
  const shotFiles = [];
  let sampling = true;
  try {
    const nb = await h.ipad.action("createNotebook", { title: `ink ${s}`, sections: 2 });
    await h.ipad.action("openNotebook", { id: nb.id });
    // The Mac follows the same notebook, as the user's Mac would.
    await h.mac.page.goto(`${h.macBase}/notebook?id=${nb.id}`, { waitUntil: "load" });
    const sid = nb.sectionId;
    const sampler = (async () => {
      while (sampling) {
        try {
          const r = await h.ipad.rendered(sid);
          snaps.push({ t: Date.now(), strokes: (r.strokes ?? []).map((x) => ({ id: x.id, bounds: x.bounds })) });
        } catch { /* mid-relayout */ }
        await wait(40);
      }
    })();
    const drawn = [];
    const shotEvery = Math.max(1, Math.floor(steps.length / shots));
    for (const [i, step] of steps.entries()) {
      if (step.draw) {
        const r = await h.ipad.action("drawStroke", { sectionId: sid, points: step.draw });
        if (r.id) drawn.push(r.id);
      } else if (step.lasso) {
        const ids = drawn.slice(0, step.lasso.first);
        const t = Date.now();
        for (const id of ids) moved.set(id, t);
        await h.ipad.action("lassoMove", { sectionId: sid, strokeIds: ids, dx: step.lasso.dx, dy: step.lasso.dy });
      } else if (step.erase) {
        const t = Date.now();
        for (const id of drawn.slice(0, 6)) erased.set(id, t);
        await h.ipad.action("eraserPass", { sectionId: sid, points: step.erase });
      }
      await wait(120);
      if (i % shotEvery === 0 || i === steps.length - 1) {
        const f = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
        await run("xcrun", ["simctl", "io", h.udid, "screenshot", f], { quiet: true, timeout: 20_000 });
        shotFiles.push(f);
      }
    }
    await wait(1500);
    sampling = false;
    await sampler;
    const conv = await h.converge(nb.id, 30_000);
    const violations = stabilityViolations(snaps, { moved, erased });
    writeFileSync(path.join(outDir, "snapshots.json"), JSON.stringify({ snaps, violations, moved: [...moved], erased: [...erased] }, null, 1));
    const sheet = `<!doctype html><meta charset=utf-8><title>${s} frames</title><style>body{font:14px system-ui;background:#111;color:#eee;margin:16px}img{width:320px;margin:4px;border:1px solid #444}</style><h1>${s} · ${scenario}</h1><p>${violations.length} stability violations; Mac converged: ${conv?.ok}</p>${shotFiles.map((f) => `<figure style="display:inline-block"><img src="${path.basename(f)}"><figcaption>${path.basename(f)}</figcaption></figure>`).join("")}`;
    writeFileSync(path.join(outDir, "frames.html"), sheet);
    return {
      name: `native ${s} (${scenario})`,
      ok: violations.length === 0 && !!conv?.ok,
      detail: `${snaps.length} snapshots, ${violations.length} violations${violations.length ? `: ${violations.slice(0, 4).map((x) => `${x.kind} ${x.id?.slice(0, 8)}${x.by ? ` by ${x.by}pt` : ""}${x.missingFor ? ` for ${x.missingFor} ms` : ""}`).join("; ")}` : ""}; Mac ${conv?.ok ? `converged in ${conv.ms} ms` : `did NOT converge: ${JSON.stringify(conv?.firstMismatch ?? conv?.summary ?? conv).slice(0, 300)}`}`,
      frames: shotFiles,
      outDir,
    };
  } finally {
    sampling = false;
    await h.close();
  }
}

if (cmd === "new") {
  if (!slug || !/^[a-z0-9-]+$/.test(slug)) { console.error("new <slug> (lowercase, digits, dashes) --symptom \"…\""); process.exit(2); }
  const symptom = String(a.symptom ?? slug.replace(/-/g, " "));
  const steps = [];
  mkdirSync(TESTS, { recursive: true });
  if (a.from) {
    const src = String(a.from).replace(/^~(?=\/)/, os.homedir());
    const rec = JSON.parse(readFileSync(src, "utf8"));
    if (rec.format !== "padsync.pencil-recording") { emit({ ok: false, steps: [{ name: "recording", ok: false, detail: `${src} isn't a padSync Pencil recording (format ${rec.format})` }] }); process.exit(1); }
    rec.id = slug;
    rec.label = `REGRESSION: ${symptom}`;
    writeFileSync(fixtureFor(slug), `${JSON.stringify(rec, null, 1)}\n`);
    steps.push({ name: "fixture", ok: true, detail: `${path.relative(REPO, fixtureFor(slug))} from ${path.basename(src)} (${rec.events?.length ?? 0} events)` });
  } else {
    const t = TEMPLATES[a.template ?? "write"];
    if (!t) { console.error(`--template one of ${Object.keys(TEMPLATES).join(", ")}`); process.exit(2); }
    copyFileSync(path.join(FIXTURES, t), fixtureFor(slug));
    const rec = JSON.parse(readFileSync(fixtureFor(slug), "utf8"));
    rec.id = slug;
    rec.label = `REGRESSION (from ${t}): ${symptom}`;
    // A gesture fixture's expected outcome belongs to the original; this copy is about the regression.
    delete rec.fixture;
    writeFileSync(fixtureFor(slug), `${JSON.stringify(rec, null, 1)}\n`);
    steps.push({ name: "fixture", ok: true, detail: `${path.relative(REPO, fixtureFor(slug))} copied from ${t}: edit its events to match the bug, or replace it with a real recording (--from)` });
  }
  // tests/pencil-regression.test.ts needs a baseline for every fixture: record today's output for this one only.
  const base = await run("npx", ["vitest", "run", "tests/pencil-regression.test.ts", "-t", `${slug} replays`], { env: { PENCIL_UPDATE_BASELINES: "1" }, timeout: 5 * 60_000 });
  steps.push({ name: "baseline", ok: base.code === 0, detail: base.code === 0 ? `tests/fixtures/pencil/baselines/${slug}.baseline.json (today's output, bug included)` : `${base.stdout}${base.stderr}`.split("\n").filter((l) => /Error|×/.test(l)).slice(0, 3).join(" | ") });
  if (!existsSync(testFor(slug))) writeFileSync(testFor(slug), testTemplate(slug, symptom));
  steps.push({ name: "failing test", ok: true, detail: path.relative(REPO, testFor(slug)) });
  let ledger = existsSync(LEDGER) ? readFileSync(LEDGER, "utf8") : "";
  if (!parseLedger(ledger).some((r) => r.slug === slug)) {
    ledger = `${ledger.trimEnd()}\n| ${slug} | ${symptom.replace(/\|/g, "/")} | ${a.platform ?? "both"} | \`${slug}.pencil.json\` | (fill in) | (fill in) | open |\n`;
    writeFileSync(LEDGER, ledger);
    steps.push({ name: "ledger", ok: true, detail: "row added to tests/fixtures/pencil/REGRESSIONS.md" });
  }
  emit({ ok: true, steps, next: [
    `Write the failing assertion in ${path.relative(REPO, testFor(slug))} and see it fail: node .claude/skills/ink-bug/scripts/ink-repro.mjs web ${slug}`,
    `If it shows on the iPad: node .claude/skills/ink-bug/scripts/ink-repro.mjs native ${slug} --scenario <write|section-grow|lasso-move|erase|open|fixture>`,
    "Fix, rerun both, then fill the ledger row's cause, fix commit and set status fixed; PENCIL_UPDATE_BASELINES=1 only if the baseline change is intended",
  ] });
} else if (cmd === "web") {
  const r = await webRun(slug);
  emit({ ok: r.ok, steps: [r] });
} else if (cmd === "native") {
  if (process.platform !== "darwin") { emit({ ok: false, steps: [{ name: "native", ok: false, detail: "needs macOS with Xcode and an iPad simulator" }] }); process.exit(1); }
  const r = await nativeRun(slug, a.scenario ?? (existsSync(fixtureFor(slug)) ? "fixture" : "write"), { shots: Number(a.shots ?? 6), scale: Number(a.scale ?? 1) });
  emit({ ok: r.ok, steps: [r], frames: r.frames, outDir: r.outDir, next: [`Look at the frames (Read the PNGs, or open ${r.outDir}/frames.html); snapshots.json has every bounds sample`] });
} else if (cmd === "both") {
  const w = await webRun(slug);
  const n = process.platform === "darwin" ? await nativeRun(slug, a.scenario ?? (existsSync(fixtureFor(slug)) ? "fixture" : "write")) : { name: "native", ok: "skipped", detail: "not macOS" };
  emit({ ok: w.ok && n.ok !== false, steps: [w, n], outDir: n.outDir, next: w.ok !== n.ok ? ["Web and native disagree: the bug (or the fix) is on one side only; check the other renderer too"] : [] });
} else if (cmd === "ledger") {
  const rows = existsSync(LEDGER) ? parseLedger(readFileSync(LEDGER, "utf8")) : [];
  const steps = [];
  const pencil = await run("npm", ["run", "test:pencil"], { timeout: 15 * 60_000 });
  steps.push({ name: "test:pencil (all fixtures vs baselines)", ok: pencil.code === 0, detail: `${pencil.stdout}`.split("\n").filter((l) => /Tests|passed|failed/.test(l)).slice(-2).join(" / ") });
  const withTests = rows.filter((r) => existsSync(testFor(r.slug)));
  if (withTests.length) {
    const t = await run("npx", ["vitest", "run", "tests/ink-regressions"], { timeout: 15 * 60_000 });
    const out = `${t.stdout}\n${t.stderr}`;
    for (const r of withTests) {
      const bad = new RegExp(`(FAIL|×).*${r.slug}`).test(out);
      steps.push({ name: `${r.slug}: ${r.symptom}`, ok: r.status === "open" ? "skipped" : !bad, detail: r.status === "open" ? "still open" : bad ? "REGRESSED" : "holds" });
    }
  }
  for (const r of rows.filter((x) => !existsSync(testFor(x.slug)))) steps.push({ name: `${r.slug}: ${r.symptom}`, ok: "skipped", detail: "no automated test yet: add one when this area is touched" });
  if (a.native) for (const sc of ["write", "section-grow", "lasso-move", "erase", "open"]) steps.push(await nativeRun(`ledger-${sc}`, sc));
  emit({ ok: steps.every((s) => s.ok !== false), steps });
} else {
  console.error("usage: ink-repro.mjs new|web|native|both|ledger …");
  process.exit(2);
}
