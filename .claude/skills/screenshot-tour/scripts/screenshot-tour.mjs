#!/usr/bin/env node
// Real screenshots of padSync's screens on each device, against a local Worker with seeded data, in
// one folder with an HTML contact sheet (tour.html) to look at or hand to reviewers.
//
//   node .claude/skills/screenshot-tour/scripts/screenshot-tour.mjs --screens library,notebook,cards
//        --devices ipad-sim,iphone-sim,mac,ipad-web [--out <dir>] [--headed]
//
// devices: ipad-sim / iphone-sim  the native app in a simulator (13-inch iPad Pro; an iPhone 18 Pro)
//          mac                    the web app at the Mac app's window size (1512×945) in Chromium
//          ipad-web               the web app as a touch iPad browser (1376×1032)
// screens: library, notebook, cards, sources, settings, doc, pencil-lab (web);
//          library, notebook, cards, capture (native — the rest open on the Mac)
//
// With a native device, the three-store harness supplies the Worker, the proxies and the Mac browser,
// and a notebook with ink is made on the iPad; web-only tours import a one-page PDF instead.

import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit, parseArgs, openNativeHarness, REPO, run, wait } from "../../_lib/padsync.mjs";
import { inkArrived, NATIVE_SCREENS, onScreen, planTour, tourCourse, WEB_SCREENS } from "./tour-lib.mjs";

const a = parseArgs();
const list = (k, d) => String(a[k] ?? d).split(",").map((s) => s.trim()).filter(Boolean);
const devices = list("devices", "ipad-sim,mac");
const screens = list("screens", "library,notebook");
const out = path.resolve(a.out ?? path.join(os.tmpdir(), "padsync-tour", new Date().toISOString().replace(/[:.]/g, "-")));
mkdirSync(out, { recursive: true });
if (a.headed) process.env.HEADED = "1";
const { shots, skipped } = planTour(devices, screens);
const results = [];
const native = devices.some((d) => d.endsWith("-sim"));
const cleanup = [];
const STROKES = 6;

try {
  let macPage = null;
  let ipadWebPage = null;
  let base = null;
  let notebook = null;
  let ipadNative = null;
  let iphoneNative = null;
  let startPhone;
  let ipadUdid = null;
  let iphoneUdid = null;

  if (native) {
    if (process.platform !== "darwin") throw new Error("native devices need macOS with Xcode");
    const session = await openNativeHarness();
    const { h } = session;
    startPhone = session.startPhone;
    cleanup.push(session.close);
    base = h.macBase;
    macPage = h.mac.page;
    ipadNative = h.ipad;
    ipadUdid = h.udid;
    // Seed: a notebook with a few strokes on the iPad. They must be on the server before the next
    // device opens, which for the iPhone means closing the iPad's app.
    const nb = await h.ipad.action("createNotebook", { title: "Screenshot tour", sections: 2 });
    notebook = nb.id;
    await h.ipad.action("openNotebook", { id: nb.id });
    for (let i = 0; i < STROKES; i++) await h.ipad.action("drawStroke", { sectionId: nb.sectionId, points: Array.from({ length: 14 }, (_, k) => [120 + i * 110 + k * 6, 160 + 10 * Math.sin(k / 2)]) });
    const { readWorker } = await import(path.join(REPO, "scripts/two-device/native-harness.mjs"));
    await inkArrived(() => readWorker(base, h.session, nb.id), STROKES, "the server");
    await h.ipad.action("closeNotebook").catch(() => null);
    if (devices.includes("ipad-web")) {
      const d = await import(path.join(REPO, "scripts/two-device/devices.mjs"));
      const ip = await d.ipad({ base });
      cleanup.push(() => ip.close());
      ipadWebPage = ip.page;
    }
  } else {
    const { startWorker } = await import(path.join(REPO, ".claude/skills/verify/scripts/verify.mjs"));
    const w = await startWorker();
    if (w.error) throw new Error(w.error);
    cleanup.push(() => w.stop());
    base = w.base;
    const d = await import(path.join(REPO, "scripts/two-device/devices.mjs"));
    const { pdf } = await import(path.join(REPO, "scripts/two-device/pdf-fixture.mjs"));
    if (devices.includes("mac")) {
      const m = await d.mac({ base });
      cleanup.push(() => m.close());
      macPage = m.page;
    }
    if (devices.includes("ipad-web")) {
      const ip = await d.ipad({ base });
      cleanup.push(() => ip.close());
      ipadWebPage = ip.page;
    }
    const seedPage = macPage ?? ipadWebPage;
    if (seedPage && screens.includes("notebook")) {
      const file = path.join(out, "seed.pdf");
      writeFileSync(file, pdf("padSync screenshot tour"));
      notebook = await d.importFile(seedPage, file, base).catch(() => null);
    }
  }

  const coursePage = macPage ?? ipadWebPage;
  if (coursePage && screens.includes("sources")) {
    await coursePage.goto(base, { waitUntil: "load" });
    const status = await coursePage.evaluate(async (changes) => (await fetch("/api/sync", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ since: 0, events: [], changes }),
    })).status, tourCourse());
    if (status !== 200) throw new Error(`seeding the course answered ${status}`);
  }

  // Take the phone shots last so the simulator slot can switch devices once.
  const ordered = [...shots.filter((s) => s.device !== "iphone-sim"), ...shots.filter((s) => s.device === "iphone-sim")];
  for (const s of ordered) {
    if (s.device === "iphone-sim" && !iphoneNative) {
      ({ phone: iphoneNative, udid: iphoneUdid } = await startPhone());
      cleanup.push(() => iphoneNative.terminate());
      await inkArrived(() => iphoneNative.rows(notebook), STROKES, "the iPhone");
    }
    const file = path.join(out, `${s.device}--${s.screen}.png`);
    try {
      if (s.device === "mac" || s.device === "ipad-web") {
        const page = s.device === "mac" ? macPage : ipadWebPage;
        if (!page) throw new Error(`${s.device} isn't open`);
        if (s.screen === "notebook" && !notebook) throw new Error("no seeded notebook");
        await page.goto(base + WEB_SCREENS[s.screen].replace("{notebook}", notebook ?? ""), { waitUntil: "load" });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
        await wait(800);
        await page.screenshot({ path: file });
      } else {
        const app = s.device === "ipad-sim" ? ipadNative : iphoneNative;
        const udid = s.device === "ipad-sim" ? ipadUdid : iphoneUdid;
        if (!app) throw new Error(`${s.device} isn't running`);
        await app.action("dismissPresented").catch(() => null);
        if (s.screen === "notebook") await app.action("openNotebook", { id: notebook });
        else { await app.action("closeNotebook").catch(() => null); await app.action("openWeb", { path: NATIVE_SCREENS[s.screen] }); }
        await wait(1200);
        await onScreen(app);
        const r = await run("xcrun", ["simctl", "io", udid, "screenshot", file], { quiet: true, timeout: 30_000 });
        if (r.code !== 0) throw new Error(r.stderr.slice(0, 200));
      }
      results.push({ ...s, file, ok: true });
    } catch (e) {
      results.push({ ...s, ok: false, error: e.message.slice(0, 300) });
    }
  }
} catch (e) {
  results.push({ device: "setup", screen: "-", ok: false, error: e.message.slice(0, 600) });
} finally {
  for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {});
}

const html = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>padSync tour</title>
<style>:root{color-scheme:light dark}body{font:14px system-ui;margin:16px;background:#fff;color:#111}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}
section{margin:0 0 32px}h2{font-size:16px}figure{display:inline-block;margin:6px;vertical-align:top;max-width:100%}img{max-width:min(560px,100%);border:1px solid #8884;border-radius:6px}figcaption{font-size:12px;opacity:.7}</style>
<h1>padSync screenshot tour</h1><p>${new Date().toISOString()} · ${devices.join(", ")}</p>
${screens.map((sc) => `<section><h2>${sc}</h2>${results.filter((r) => r.screen === sc).map((r) => r.ok ? `<figure><img src="${path.basename(r.file)}" alt="${r.device} ${sc}"><figcaption>${r.device}${r.note ? ` · ${r.note}` : ""}</figcaption></figure>` : `<p>${r.device}: failed: ${r.error}</p>`).join("")}${skipped.filter((x) => x.screen === sc).map((x) => `<p>${x.device}: skipped (${x.reason})</p>`).join("")}</section>`).join("")}`;
writeFileSync(path.join(out, "tour.html"), html);
emit({
  ok: results.every((r) => r.ok),
  out,
  tour: path.join(out, "tour.html"),
  shots: results,
  skipped,
  steps: results.map((r) => ({ name: `${r.device} ${r.screen}`, ok: r.ok, detail: r.ok ? r.file : r.error })),
  next: ["Look at the PNGs (Read them) before describing them; share tour.html (html_preview / an Artifact) if the user wants to see them"],
});
