#!/usr/bin/env node
// End-to-end performance benchmark for padSync against a production build + local Worker.
//
// Usage:
//   npm run build && node scripts/benchmark-app.mjs [--out /path/to/results.json]
//
// Starts an isolated local Worker on port 8791 (with a temp PADSYNC_STATE_DIR, never touching
// worker/.cloudflare), seeds a realistic multi-notebook / multi-stroke / multi-card dataset in
// both the Worker room and the browser's IndexedDB, and measures every major user action.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { targetFor } from "../.claude/skills/perf-guard/scripts/focus.mjs";
import { chrome, sessionToken } from "./two-device/devices.mjs";

const PORT = Number(process.env.BENCH_PORT ?? 8791);
const BASE = `http://localhost:${PORT}`;
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(url, timeoutMs = 45_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch {}
    await wait(250);
  }
  throw new Error(`Worker at ${url} did not become healthy within ${timeoutMs}ms`);
}

function makeStrokePts(seed, count = 40) {
  const pts = [];
  const bx = 40 + (seed * 37) % 600;
  const by = 40 + (seed * 53) % 800;
  for (let i = 0; i < count; i++) {
    pts.push(
      Math.round((bx + i * 3.2 + Math.sin(i * 0.4 + seed) * 6) * 10) / 10,
      Math.round((by + Math.cos(i * 0.3 + seed) * 10) * 10) / 10,
      0.5,
      i * 4,
    );
  }
  return pts;
}

function makeRichHtml(idx) {
  const eqs = Array.from({ length: 12 }, (_, k) =>
    `<p>Theorem ${idx}.${k + 1}: Given $f(x) = \\int_0^x e^{-t^2}\\,dt$, we have $$\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6} + \\epsilon_{${idx},${k}}$$</p>`,
  ).join("\n");
  return `<section data-concept="concept-${idx}"><h2>Section ${idx}: Spectral Analysis</h2>${eqs}<pre><code>function solve(n) { return n * (n + 1) / 2; }</code></pre></section>`;
}

/** Seed realistic entities into the Worker room via /api/sync so both server & client have real scale. */
async function seedRoom(cookie) {
  const now = Date.now();
  const hlc = (i) => `${String(now - 100_000 + i).padStart(13, "0")}-0000-seed`;
  const changes = [];
  let seq = 1;

  // 6 folders (bench-folder-0 and bench-folder-1 are courses with real CourseData)
  const folderIds = [];
  for (let f = 0; f < 6; f++) {
    const id = `bench-folder-${f}`;
    folderIds.push(id);
    const course =
      f === 0
        ? {
            code: "CS101",
            weeks: [
              { n: 1, label: "Foundations" },
              { n: 2, label: "Spectral Methods" },
              { n: 3, label: "Applications" },
            ],
            concepts: [
              { id: "C1.1", label: "Inner Products", week: 1 },
              { id: "C1.2", label: "Orthogonality", week: 1 },
              { id: "C2.1", label: "Spectral Decomposition", week: 2 },
              { id: "C2.2", label: "Fourier Series", week: 2 },
              { id: "C3.1", label: "Parseval Identity", week: 3 },
            ],
          }
        : f === 1
          ? { code: "CS102" }
          : undefined;
    changes.push({
      id, kind: "folder", notebookId: id, parentId: "", deleted: 0, hlc: hlc(seq++),
      data: { name: `Course ${f + 101}`, createdAt: now - 86_400_000 * (f + 1), ...(course ? { course } : {}) },
    });
  }

  // 12 source files for bench-folder-0 so /sources mounts PipelineWorkspace with populated sources.
  // Fingerprints stay non-64-hex so sourcePdfId() returns undefined and offline runs avoid PDF 404s.
  const course0Sources = [
    { path: "Week 01/L01-Inner-Products.pdf", class: "readable", state: "processed", size: 1_240_000, units: 4 },
    { path: "Week 01/L02-Orthogonality.pdf", class: "readable", state: "processed", size: 980_000, units: 3 },
    { path: "Week 01/Recording-W01.mp4", class: "video", state: "processed", size: 84_500_000, units: 2 },
    { path: "Week 01/Syllabus.pdf", class: "admin", state: "processed", size: 210_000, units: 1 },
    { path: "Week 01/Tutorial-01.pdf", class: "problem", state: "processed", size: 540_000, units: 5 },
    { path: "Week 02/L03-Spectral-Theorem.pdf", class: "readable", state: "processed", size: 1_480_000, units: 4 },
    { path: "Week 02/L04-Fourier-Series.pdf", class: "readable", state: "changed", size: 1_120_000, units: 3 },
    { path: "Week 02/Recording-W02.mp4", class: "video", state: "changed", size: 91_200_000, units: 2 },
    { path: "Week 02/Tutorial-02.pdf", class: "problem", state: "changed", size: 615_000, units: 4 },
    { path: "Week 03/L05-Parseval-Identity.pdf", class: "readable", state: "new", size: 1_310_000 },
    { path: "Week 03/L06-Applications.pdf", class: "readable", state: "new", size: 890_000 },
    { path: "Week 03/Tutorial-03.pdf", class: "problem", state: "new", size: 495_000 },
  ];
  for (let i = 0; i < course0Sources.length; i++) {
    const spec = course0Sources[i];
    const fp = `bench-src-fp-${i}`;
    changes.push({
      id: `bench-src-${i}`, kind: "source", notebookId: folderIds[0], parentId: "", deleted: 0, hlc: hlc(seq++),
      data: {
        name: spec.path.split("/").pop(),
        path: spec.path,
        class: spec.class,
        origin: "folder",
        fingerprint: fp,
        size: spec.size,
        modifiedAt: now - 86_400_000 * (course0Sources.length - i),
        state: spec.state,
        addedAt: now - 86_400_000 * 14,
        seenAt: now - 3_600_000,
        ...(spec.units != null
          ? { processed: { fingerprint: spec.state === "processed" ? fp : `${fp}-prev`, at: now - 7_200_000, units: spec.units } }
          : {}),
      },
    });
  }
  const firstSourcePath = [...course0Sources].sort((a, b) => a.path.localeCompare(b.path))[0].path;

  // 40 notebooks: notebook 0 is a heavy 20-section notebook with 600 strokes + rich HTML;
  // notebooks 1..39 have 3 sections and 45 strokes each (~2,355 strokes total).
  const heavyNbId = "bench-nb-0";
  let heavySec0Id = "";
  for (let n = 0; n < 40; n++) {
    const nbId = `bench-nb-${n}`;
    const folderId = n > 0 && n < 30 ? folderIds[n % folderIds.length] : undefined;
    changes.push({
      id: nbId, kind: "notebook", notebookId: nbId, parentId: "", deleted: 0, hlc: hlc(seq++),
      data: {
        title: n === 0 ? "Heavy Spectral Methods Notes" : `Lecture ${n}: Topic ${["Calculus", "Algebra", "Signals", "Optics", "Graphs"][n % 5]}`,
        createdAt: now - 3_600_000 * (n + 1),
        ...(folderId ? { folderId } : {}),
      },
    });
    const secCount = n === 0 ? 20 : 3;
    for (let s = 0; s < secCount; s++) {
      const secId = `bench-sec-${n}-${s}`;
      if (n === 0 && s === 0) heavySec0Id = secId;
      const isHtmlSec = n === 0 && s % 2 === 0;
      changes.push({
        id: secId, kind: "section", notebookId: nbId, parentId: "", deleted: 0, hlc: hlc(seq++),
        data: {
          order: s + 1,
          createdAt: now - 3_600_000 * (n + 1) + s * 1000,
          template: "dots",
          minHeight: 1100,
          blocks: isHtmlSec ? [] : [{ type: "markdown", text: `### Notes ${n}.${s}\n\nLet $x_k = \\alpha_k + \\beta_k$.` }],
          ...(isHtmlSec ? { html: { body: makeRichHtml(s), css: `.math-block { margin: 8px 0; } h2 { font-weight: 600; }`, width: 0.48 } } : {}),
        },
      });
      const strokeCount = n === 0 ? 30 : 15;
      for (let k = 0; k < strokeCount; k++) {
        changes.push({
          id: `bench-st-${n}-${s}-${k}`, kind: "stroke", notebookId: nbId, parentId: secId, deleted: 0, hlc: hlc(seq++),
          data: {
            tool: k % 9 === 0 ? "highlighter" : "pen",
            color: k % 9 === 0 ? "#facc15" : "#111827",
            size: k % 9 === 0 ? 20 : 3.2,
            pts: makeStrokePts(n * 1000 + s * 100 + k, n === 0 ? 35 : 24),
          },
        });
      }
    }
  }

  // 200 flashcards + cardstates
  for (let c = 0; c < 200; c++) {
    const nbId = `bench-nb-${c % 10}`;
    const cardId = `bench-card-${c}`;
    changes.push({
      id: cardId, kind: "card", notebookId: nbId, parentId: "", deleted: 0, hlc: hlc(seq++),
      data: {
        front: `What is the key identity for concept #${c}? ($x^2 + y^2 = r^2$)`,
        back: `By Parseval's theorem, $\\sum |c_n|^2 = \\frac{1}{2\\pi} \\int |f(t)|^2 dt$ (item ${c}).`,
        status: "approved",
        createdAt: now - 10_000_000 + c * 1000,
      },
    });
    changes.push({
      id: `bench-cs-${c}`, kind: "cardstate", notebookId: nbId, parentId: cardId, deleted: 0, hlc: hlc(seq++),
      data: {
        due: now - 60_000 * (c % 50),
        stability: 2.5,
        difficulty: 5.0,
        reps: c % 4,
        lapses: 0,
        state: c % 3,
      },
    });
  }

  // Push in batches of 150 via /api/sync
  for (let i = 0; i < changes.length; i += 150) {
    const batch = changes.slice(i, i + 150);
    const res = await fetch(`${BASE}/api/sync`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `padsync_session=${cookie}` },
      body: JSON.stringify({ since: 0, changes: batch, events: [] }),
    });
    if (!res.ok) throw new Error(`Seed batch ${i} failed: ${res.status} ${await res.text()}`);
  }
  return {
    heavyNbId,
    heavySec0Id,
    totalEntities: changes.length,
    course0SourceCount: course0Sources.length,
    firstSourcePath,
  };
}

const stateDir = mkdtempSync(path.join(os.tmpdir(), "padsync-bench-state-"));
const profileDir = mkdtempSync(path.join(os.tmpdir(), "padsync-bench-profile-"));

const server = spawn(process.execPath, ["scripts/two-device/serve.mjs"], {
  env: { ...process.env, PORT: String(PORT), PADSYNC_STATE_DIR: stateDir },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverErr = "";
server.stderr.on("data", (d) => { serverErr += d.toString(); });

const results = [];
const record = (name, ms, meta = {}) => {
  const target = targetFor(name);
  const status = ms > target ? "SLOW" : "OK";
  results.push({ name, ms: Math.round(ms * 10) / 10, target, status, ...meta });
  const badge = status === "SLOW" ? `OVER ${target}ms` : "PASS";
  const extra = Object.keys(meta).length ? `  (${Object.entries(meta).map(([k, v]) => `${k}=${v}`).join(", ")})` : "";
  console.log(`  [${badge.padEnd(11)}] ${name.padEnd(44)} ${ms.toFixed(1).padStart(8)} ms${extra}`);
};

  let ctx;
  try {
  console.log(`Starting isolated local Worker on ${BASE}...`);
  await waitForHealth(BASE);
  const cookie = sessionToken();

  console.log("Seeding realistic dataset (40 notebooks, 160 sections, ~2,355 strokes, 200 cards, 12 sources)...");
  const tSeed = performance.now();
  const seeded = await seedRoom(cookie);
  console.log(`Seeded ${seeded.totalEntities} entities in ${(performance.now() - tSeed).toFixed(0)} ms.\n`);

  ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: chrome(),
    headless: true,
    viewport: { width: 1440, height: 900 },
  });
  await ctx.addCookies([{ name: "padsync_session", value: cookie, url: BASE }]);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));

  // Track initial network bytes on first cold load
  const initialAssets = { jsBytes: 0, cssBytes: 0, jsFiles: 0, cssFiles: 0 };
  const onResponse = async (res) => {
    try {
      const url = res.url();
      if (!url.startsWith(BASE)) return;
      const ct = res.headers()["content-type"] ?? "";
      if (ct.includes("javascript") || url.endsWith(".js")) {
        const len = Number(res.headers()["content-length"] ?? 0) || (await res.body().catch(() => Buffer.alloc(0))).length;
        initialAssets.jsBytes += len;
        initialAssets.jsFiles++;
      } else if (ct.includes("css") || url.endsWith(".css")) {
        const len = Number(res.headers()["content-length"] ?? 0) || (await res.body().catch(() => Buffer.alloc(0))).length;
        initialAssets.cssBytes += len;
        initialAssets.cssFiles++;
      }
    } catch {}
  };
  page.on("response", onResponse);

  console.log("Running end-to-end benchmarks:\n");

  // Timestamp the route in the browser. Selector polling and the round trip to
  // Node must not contribute to visible latency. Sample at paint cadence, then
  // let the browser present the first frame with the expected content.
  const library = '[data-item-id="bench-nb-0"] [data-opener]';
  const section = '[data-section-id]';
  const visibleFrame = (selectors) => page.evaluate((selectors) => new Promise((resolve, reject) => {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const isVisible = (el) => {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const box = el.getBoundingClientRect();
      return box.width && box.height && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
    };
    const deadline = performance.now() + 30_000;
    const check = () => {
      const ready = list.every((selector) => [...document.querySelectorAll(selector)].some(isVisible));
      if (ready) requestAnimationFrame(() => resolve(performance.now()));
      else if (performance.now() > deadline) reject(new Error("No visible content for " + list.join(", ")));
      else requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }), selectors);
  const openRoute = async (path, selector) => {
    await page.goto(BASE + path, { waitUntil: "domcontentloaded" });
    return visibleFrame(selector);
  };
  const coldMs = await openRoute("/", library);
  record("Cold load + initial sync (3,000 entities)", coldMs, {
    jsKB: Math.round(initialAssets.jsBytes / 1024),
    cssKB: Math.round(initialAssets.cssBytes / 1024),
    jsFiles: initialAssets.jsFiles,
  });
  page.off("response", onResponse);
  await wait(800);

  await page.reload({ waitUntil: "domcontentloaded" });
  const warmMs = await visibleFrame(library);
  const navTiming = await page.evaluate(() => {
    const n = performance.getEntriesByType("navigation")[0];
    return n ? { ttfb: Math.round(n.responseStart - n.requestStart), domInteractive: Math.round(n.domInteractive), domComplete: Math.round(n.domComplete), loadEnd: Math.round(n.loadEventEnd) } : {};
  });
  record("Warm reload Library (40 notebooks)", warmMs, navTiming);

  // 3. Library search filter
  const searchInput = page.locator('input[placeholder*="Search" i], input[type="search"]').first();
  if (await searchInput.count()) {
    const tSearch = performance.now();
    await searchInput.fill("Spectral");
    await page.waitForFunction(() => document.body.innerText.includes("Heavy Spectral Methods Notes") && !document.body.innerText.includes("Lecture 35:"));
    record("Library search filter (40 -> 1)", performance.now() - tSearch);
    await searchInput.fill("");
    await page.waitForSelector('text=Lecture 35:', { timeout: 5000 });
  }

  // 4. Library view toggle (grid -> list -> grid)
  const listBtn = page.locator('button[aria-label*="list" i], button[title*="list" i]').first();
  if (await listBtn.count()) {
    const tView = performance.now();
    await listBtn.click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    record("Library switch Grid -> List", performance.now() - tView);
  }

  // 5. Open heavy notebook (20 sections, 600 strokes, 10 rich HTML+KaTeX sections)
  record("Open heavy notebook (20 secs, 600 strokes)", await openRoute(`/notebook?id=${seeded.heavyNbId}`, section));

  // 6. Scroll heavy notebook through multiple sections
  const tScroll = performance.now();
  await page.evaluate(async () => {
    const scroller = document.querySelector("[data-notebook-scroll]") || document.scrollingElement || document.documentElement;
    for (let i = 1; i <= 5; i++) {
      scroller.scrollTop = i * 2400;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    scroller.scrollTop = 0;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  record("Scroll 5x through heavy notebook (20 secs)", performance.now() - tScroll);

  // 7. Draw a stroke on the first section canvas
  const canvas = page.locator("canvas").first();
  if (await canvas.count()) {
    const box = await canvas.boundingBox();
    if (box) {

      await page.mouse.move(box.x + 80, box.y + 80);
      await page.mouse.down();
      for (let i = 1; i <= 10; i++) {
        await page.mouse.move(box.x + 80 + i * 12, box.y + 80 + Math.sin(i) * 8);
      }
      const released = await page.evaluate(() => performance.now());
      await page.mouse.up();
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      record("Stroke release to next paint (synthetic)", (await page.evaluate(() => performance.now())) - released);
    }
  }

  // 8. Worker API: Page History endpoint with seeded DB
  const tHist = performance.now();
  const histRes = await page.evaluate(async ([nbId, secId]) => {
    const r = await fetch(`/api/notebooks/${encodeURIComponent(nbId)}/history?sectionId=${encodeURIComponent(secId)}`);
    return { status: r.status, len: (await r.text()).length };
  }, [seeded.heavyNbId, seeded.heavySec0Id]);
  record("API GET /notebooks/:id/history", performance.now() - tHist, { status: histRes.status, bytes: histRes.len });

  // 9. Worker API: Chat threads list
  const tThreads = performance.now();
  const threadsRes = await page.evaluate(async () => {
    const r = await fetch(`/api/chat/threads`);
    return { status: r.status, len: (await r.text()).length };
  });
  record("API GET /chat/threads", performance.now() - tThreads, { status: threadsRes.status });

  // 10. Navigate to /cards (200 cards + cardstates)
  record("Open /cards (200 cards + states)", await openRoute("/cards", "main [data-testid=review-card]"));

  // 11. Navigate to /sources for populated course bench-folder-0 (PipelineWorkspace + seeded sources)
  const sourcesReady = [
    '[data-sources-view] h1[title="Course 101"]',
    '[data-sources-view] [data-testid="source-row"]',
    '[data-sources-view] .pipeline-workspace .pw-source select',
    `[data-sources-view] main span[title="${seeded.firstSourcePath}"]`,
  ];
  record(
    "Open /sources (course, 12 files, workspace)",
    await openRoute("/sources?course=bench-folder-0", sourcesReady),
  );
  const sourcesCheck = await page.evaluate((firstPath) => ({
    workspace: !!document.querySelector('[data-sources-view] .pipeline-workspace'),
    sourceRows: document.querySelectorAll('[data-sources-view] [data-testid="source-row"]').length,
    sourceOptions: document.querySelectorAll('[data-sources-view] .pipeline-workspace .pw-source select option').length,
    selectedHeader: !!document.querySelector(`[data-sources-view] main span[title="${firstPath}"]`),
  }), seeded.firstSourcePath);
  if (
    !sourcesCheck.workspace ||
    sourcesCheck.sourceRows !== seeded.course0SourceCount ||
    sourcesCheck.sourceOptions !== seeded.course0SourceCount + 1 ||
    !sourcesCheck.selectedHeader
  ) {
    throw new Error("Populated /sources benchmark did not mount PipelineWorkspace with seeded sources: " + JSON.stringify(sourcesCheck));
  }

  // 12. Navigate to /settings
  record("Open /settings", await openRoute("/settings", "main h1"));

  // 13. SPA navigation: Settings -> Library -> Heavy Notebook -> Cards -> Library
  const tBack = await page.evaluate(() => performance.now());
  await page.locator('a[href="/"]').first().click();
  record("SPA navigate Settings -> Library", (await visibleFrame(library)) - tBack);

  const tSpaNb = await page.evaluate(() => performance.now());
  await page.locator(library).first().click();
  record("SPA open heavy notebook (click from Library)", (await visibleFrame(section)) - tSpaNb);

  // 14. In-browser IndexedDB stress: simulate bulk rewrite of 150 strokes (like lasso move/erase)
  // Wait — measure via real IDB read/write + check actual app modules in unit bench too.

  await ctx.close();
  ctx = null;

  const slow = results.filter((r) => r.ms > r.target);
  console.log(`\nSummary: ${results.length - slow.length}/${results.length} actions within target` + (slow.length ? ` (${slow.length} over budget)` : " (ALL WITHIN BUDGET!)"));
  if (outPath) writeFileSync(outPath, JSON.stringify({ at: Date.now(), results }, null, 2));
} catch (err) {
  console.error("Benchmark failed:", err);
  if (serverErr) console.error("Worker stderr:\n", serverErr);
  process.exitCode = 1;
} finally {
  try { await ctx?.close(); } catch {}
  server.kill("SIGTERM");
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(profileDir, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
}
