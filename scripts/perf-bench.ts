// Offline reproducible benchmark suite for padSync across Worker, Web App, and Bridge.
// Run with: npx vitest run --include scripts/perf-bench.ts --reporter verbose

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { JSDOM } from "jsdom";
import "fake-indexeddb/auto";

import { testRoom } from "../tests/helpers/room";
import { cleanText, parseSync, type WireEntity } from "../worker/src/core";
import { compileAnnotationSvg, assertSafeSvg, rasterizeSvg, type AnnotationPrimitive } from "../bridge/visual-compiler.ts";
import { speakable, nextSentences } from "../bridge/speech-text.ts";
import { parseClaudeLine, dialogueParts } from "../bridge/lib.ts";
import { replayMessage, userMessage, usageOf } from "../bridge/voice-pool.ts";
import { renderMarkdown, renderChatMarkdown, renderMarkdownDocument, tex } from "@/lib/markdown";
import { renderHtmlBody, scopeCss, clearHtmlCache } from "@/lib/html-page";
import { db } from "@/lib/db";
import type { Entity } from "@/lib/types";

interface Stats {
  name: string;
  runs: number;
  p50: number;
  p95: number;
  p99: number;
  mean: number;
  opsPerSec?: number;
}

function summarize(name: string, timesMs: number[], itemsPerRun = 0): Stats {
  const sorted = [...timesMs].sort((a, b) => a - b);
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const p50 = pick(0.5);
  return {
    name,
    runs: sorted.length,
    p50,
    p95: pick(0.95),
    p99: pick(0.99),
    mean,
    opsPerSec: itemsPerRun && p50 > 0 ? Math.round((itemsPerRun / p50) * 1000) : undefined,
  };
}

function benchSync(name: string, fn: () => void, warmup = 3, runs = 15, itemsPerRun = 0): Stats {
  for (let i = 0; i < warmup; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return summarize(name, times, itemsPerRun);
}

async function benchAsync(name: string, fn: () => Promise<void>, warmup = 2, runs = 7, itemsPerRun = 0): Promise<Stats> {
  for (let i = 0; i < warmup; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  return summarize(name, times, itemsPerRun);
}

function fmt(s: Stats) {
  const ops = s.opsPerSec ? `  (${s.opsPerSec.toLocaleString()} ops/s)` : "";
  return `  ${s.name.padEnd(46)} p50=${s.p50.toFixed(2).padStart(7)}ms  p95=${s.p95.toFixed(2).padStart(7)}ms  p99=${s.p99.toFixed(2).padStart(7)}ms${ops}`;
}

function makeWireStroke(id: string, nb: string, sec: string, seed: number, wall: number): WireEntity {
  const pts: number[] = [];
  for (let i = 0; i < 40; i++) {
    pts.push(40 + i * 3 + (seed % 7), 40 + i * 2 + (seed % 5), 0.5, i * 4);
  }
  return {
    id,
    kind: "stroke",
    notebookId: nb,
    parentId: sec,
    data: { tool: "pen", color: "#111827", size: 3.2, pts, t0: wall, input: "pencil", device: "ipad" },
    hlc: `${String(wall).padStart(13, "0")}-${String(seed % 10000).padStart(4, "0")}-bench`,
    deleted: 0,
  };
}

describe("padSync Offline Performance Benchmarks", () => {
  it("1. Worker & DO SQLite benchmarks + query plans", () => {
    const results: Stats[] = [];

    // 1a. parseSync on 500 entities + 100 events
    const changes500 = Array.from({ length: 500 }, (_, i) =>
      makeWireStroke(`st-${i}`, `nb-${i % 10}`, `sec-${i % 50}`, i, 1700000000000 + i),
    );
    const events100 = Array.from({ length: 100 }, (_, i) => ({
      id: `ev-${i}`,
      notebookId: `nb-${i % 10}`,
      sectionId: `sec-${i % 50}`,
      type: "visit",
      t: 1700000000000 + i,
      device: "ipad",
      data: { page: i % 20, durationMs: 1200 },
    }));
    const syncPayload = { since: 0, changes: changes500, events: events100 };
    results.push(benchSync("worker: parseSync (500 entities + 100 ev)", () => {
      const r = parseSync(syncPayload);
      if (!r.success) throw new Error("parseSync failed");
    }, 3, 15, 600));

    // 1b. cleanText on 500 strokes
    results.push(benchSync("worker: cleanText (500 stroke payloads)", () => {
      for (const c of changes500) cleanText(c.data);
    }, 3, 20, 500));

    // 1c. SyncStore.sync push 500 new strokes
    results.push(benchSync("worker: SyncStore.sync push 500 new", () => {
      const tr = testRoom();
      tr.core.store.sync({ since: 0, changes: changes500, events: [] });
    }, 2, 7, 500));

    // 1d. SyncStore.sync rewrite 200 existing strokes (hits keepRevision)
    const trRewrite = testRoom();
    trRewrite.core.store.sync({ since: 0, changes: changes500, events: [] });
    let tick = 1700000100000;
    results.push(benchSync("worker: SyncStore.sync rewrite 200 (rev)", () => {
      tick += 10_000; // past REVISION_COALESCE_MS so keepRevision inserts
      trRewrite.setNow(tick);
      const batch = Array.from({ length: 200 }, (_, i) =>
        makeWireStroke(`st-${i}`, `nb-${i % 10}`, `sec-${i % 50}`, i + 1, tick + i),
      );
      trRewrite.core.store.sync({ since: trRewrite.core.store.head(), changes: batch, events: [] });
    }, 2, 9, 200));

    // 1e. SyncStore.sync pull 1,000 rows (since=0)
    const trPull = testRoom();
    for (let b = 0; b < 4; b++) {
      const batch = Array.from({ length: 500 }, (_, i) =>
        makeWireStroke(`st-${b * 500 + i}`, `nb-${i % 10}`, `sec-${i % 50}`, i, 1700000000000 + b * 500 + i),
      );
      trPull.core.store.sync({ since: trPull.core.store.head(), changes: batch, events: [] });
    }
    results.push(benchSync("worker: SyncStore.sync pull 2000 rows", () => {
      trPull.core.store.sync({ since: 0, changes: [], events: [] });
    }, 3, 15, 2000));

    // 1f. SyncStore.snapshot over 2,000 rows
    results.push(benchSync("worker: SyncStore.snapshot 2000 rows", () => {
      trPull.core.store.snapshot({ after: 0, fresh: true });
    }, 3, 15, 2000));

    // 1g. Ephemeral /ws relay (5,000 ink frames to 2 devices)
    const trWs = testRoom();
    let relayed = 0;
    const sender = { tag: "device", frames: [] as unknown[], send() {} };
    // Connect raw lightweight sockets directly on RoomCore to avoid testRoom JSON.parse overhead in mock
    const fastCore = trWs.core;
    const rawSockets = [sender, { tag: "device", frames: [], send() { relayed++; } }, { tag: "device", frames: [], send() { relayed++; } }];
    // Also test through trWs.connect to measure real RoomCore.webSocketMessage
    const ws1 = trWs.connect();
    const ws2 = trWs.connect();
    // Override mock send to avoid benchmarking test helper's JSON.parse
    ws1.send = () => {};
    ws2.send = () => { relayed++; };
    // Patch core's deps.send via direct benchmark on RoomCore with lightweight deps
    const inkFrame = JSON.stringify({
      t: "ink", notebookId: "nb-1", sectionId: "sec-1", id: "live-1",
      tool: "pen", color: "#111", size: 3, pts: [10, 20, 0.5, 0, 14, 23, 0.5, 8, 19, 27, 0.6, 16, 25, 31, 0.6, 24],
    });
    const viewFrame = JSON.stringify({ t: "view", notebookId: "nb-1", sectionId: "sec-1", scrollY: 420.5, zoom: 1.0, at: 1700000000000 });
    void fastCore;
    void rawSockets;
    // Use real RoomCore with minimal non-parsing send stub
    const trRelay = testRoom();
    const relayCore = new (trRelay.core.constructor as typeof trRelay.core.constructor)({
      sql: trRelay.room.sql,
      transaction: trRelay.room.transaction,
      env: trRelay.env,
      now: () => 1700000000000,
      waitUntil: () => {},
      send: () => { relayed += 2; return 2; },
      tags: () => ["device"],
    });
    results.push(benchSync("worker: /ws ephemeral relay (5000 frames)", () => {
      for (let i = 0; i < 2500; i++) {
        relayCore.webSocketMessage(sender, inkFrame);
        relayCore.webSocketMessage(sender, viewFrame);
      }
    }, 3, 15, 5000));

    // Query plan audit
    const plans: [string, string][] = [
      ["entities by seq", "EXPLAIN QUERY PLAN SELECT seq, id, hlc FROM entities WHERE seq > 100 ORDER BY seq LIMIT 256"],
      ["entities by kind+seq", "EXPLAIN QUERY PLAN SELECT seq FROM entities WHERE seq > 0 AND seq <= 1000 AND kind IN ('notebook','card') ORDER BY seq LIMIT 32"],
      ["entities by nb+parent", "EXPLAIN QUERY PLAN SELECT * FROM entities WHERE notebook_id = 'nb-1' AND parent_id = 'sec-1'"],
      ["revisions coalesce", "EXPLAIN QUERY PLAN SELECT 1 FROM entity_revisions WHERE entity_id = 'st-1' AND saved_at > 100 LIMIT 1"],
      ["jobs thread rev", "EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE thread_id = 'th-1' AND rev > 5 ORDER BY turn"],
      ["jobs queued claim", "EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1"],
      ["pdfs unreachable", "EXPLAIN QUERY PLAN SELECT p.* FROM notebook_pdfs p WHERE p.ready = 0 AND p.created_at < 100 ORDER BY p.created_at LIMIT 20"],
    ];
    console.log("\n=== WORKER & DO SQLITE BENCHMARKS ===");
    for (const r of results) console.log(fmt(r));
    console.log("  --- EXPLAIN QUERY PLAN ---");
    for (const [label, q] of plans) {
      const rows = trPull.db.prepare(q).all() as { detail: string }[];
      console.log(`  ${label.padEnd(24)} -> ${rows.map(r => r.detail).join(" | ")}`);
    }
    expect(relayed).toBeGreaterThan(0);
  });

  it("2. Web App bundle, markdown/HTML rendering, and Dexie benchmarks", async () => {
    // 2a. Bundle stats
    const assetsDir = join(process.cwd(), "out/assets");
    const files = readdirSync(assetsDir);
    let totalJsRaw = 0, totalJsGzip = 0;
    const keyChunks: Record<string, { raw: number; gzip: number }> = {};
    for (const f of files) {
      if (!f.endsWith(".js") && !f.endsWith(".css")) continue;
      const buf = readFileSync(join(assetsDir, f));
      const gz = gzipSync(buf, { level: 9 }).byteLength;
      if (f.endsWith(".js")) {
        totalJsRaw += buf.byteLength;
        totalJsGzip += gz;
      }
      const prefix = f.replace(/-[A-Za-z0-9_-]{8}\.(js|css)$/, ".$1");
      if (["index.js", "html-page.js", "pdf.js", "DocPage.js", "Library.js", "NotebookEditor.js", "ChatPanel.js", "SourcesView.js", "CardsView.js", "SettingsView.js", "schemas.js", "index.css"].includes(prefix)) {
        keyChunks[prefix] = { raw: buf.byteLength, gzip: gz };
      }
    }
    console.log("\n=== WEB APP BUNDLE SIZES ===");
    for (const [k, v] of Object.entries(keyChunks).sort((a, b) => b[1].gzip - a[1].gzip)) {
      console.log(`  ${k.padEnd(22)} raw=${(v.raw / 1024).toFixed(1).padStart(7)} KB   gzip=${(v.gzip / 1024).toFixed(1).padStart(7)} KB`);
    }
    console.log(`  ${"TOTAL JS (excl pdf.worker)".padEnd(22)} raw=${(totalJsRaw / 1024).toFixed(1).padStart(7)} KB   gzip=${(totalJsGzip / 1024).toFixed(1).padStart(7)} KB`);

    // 2b. Markdown + KaTeX + HTML page rendering
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = dom.window;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).document = dom.window.document;

    const results: Stats[] = [];
    const mathExprs = [
      "x^2 + y^2 = r^2", "\\forall x \\in \\mathbb{R},\\; x^2 \\ge 0",
      "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}", "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
      "A \\subseteq B \\iff \\forall x (x \\in A \\Rightarrow x \\in B)", "\\det(A - \\lambda I) = 0",
      "f'(x) = \\lim_{h \\to 0} \\frac{f(x+h) - f(x)}{h}", "\\mathbf{v} \\cdot \\mathbf{w} = \\|\\mathbf{v}\\|\\|\\mathbf{w}\\|\\cos\\theta",
      "\\red{x} + \\blue{y} = \\green{z}", "P(A \\mid B) = \\frac{P(B \\mid A)P(A)}{P(B)}",
    ];
    results.push(benchSync("web: tex() 200 expressions (repeated)", () => {
      for (let i = 0; i < 200; i++) tex(mathExprs[i % mathExprs.length], i % 4 === 0);
    }, 2, 11, 200));

    const sampleMd = `## Induction Proof\n\n:::key Key Idea\nTo prove $P(n)$ for all $n \\in \\mathbb{N}$, establish the base case $P(0)$ and the inductive step $P(k) \\Rightarrow P(k+1)$.\n:::\n\nConsider the sum:\n\n$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$\n\nHere is a quick verification in Python:\n\n\`\`\`python\ndef tri(n: int) -> int:\n    return n * (n + 1) // 2\n\`\`\`\n\nNotice [the base case]{.blue} holds since $0 = \\frac{0 \\cdot 1}{2}$, and [the inductive step]{.green} adds $k+1$ to both sides.`;

    let mdCounter = 0;
    results.push(benchSync("web: renderMarkdown (cold)", () => {
      renderMarkdown(sampleMd + `\n\nStep ${mdCounter++}.`);
    }, 2, 11, 1));

    const streamChunks = Array.from({ length: 30 }, (_, i) =>
      sampleMd.slice(0, Math.floor(((i + 1) / 30) * sampleMd.length)),
    );
    results.push(benchSync("web: renderChatMarkdown streaming (30 ticks)", () => {
      const salt = `<!--${mdCounter++}-->`;
      for (const ch of streamChunks) renderChatMarkdown(ch + salt, { streaming: true });
    }, 2, 7, 30));

    const bigDoc = Array.from({ length: 40 }, (_, i) =>
      `### Section ${i + 1}: Concept $x_${i}$\n\nParagraph explaining $\\forall x \\in \\mathbb{R}$, we have $f_${i}(x) = x^2 + ${i}$.\n\n- Bullet one with [highlight]{.hl-yellow}\n- Bullet two with $\\frac{a}{b}$\n`,
    ).join("\n");
    let docSalt = 0;
    results.push(benchSync("web: renderMarkdownDocument (40 sections)", () => {
      renderMarkdownDocument(bigDoc + `\nEnd ${docSalt++}`);
    }, 2, 7, 1));

    const sampleHtml = `<section data-concept="induction"><h1>Mathematical Induction</h1><p>For all \\(n \\in \\mathbb{N}\\), we have <span data-math>\\sum_{i=1}^n i = \\frac{n(n+1)}{2}</span>.</p><div data-math="display">P(0) \\land (\\forall k, P(k) \\Rightarrow P(k+1)) \\Rightarrow \\forall n, P(n)</div><p>Also notice \\(x^2 + y^2 = r^2\\) and \\(A \\subseteq B\\).</p></section>`;
    const sampleCss = `:root { --accent: #2563eb; } body { font-family: Georgia, serif; line-height: 1.6; } @media (max-width: 720px) { body { font-size: 15px; } } h1, h2 { color: var(--accent); } .callout { border-left: 3px solid var(--accent); padding: 0.5rem 1rem; }`;
    results.push(benchSync("web: renderHtmlBody (cold, 10 pages)", () => {
      clearHtmlCache();
      for (let i = 0; i < 10; i++) renderHtmlBody(sampleHtml + `<!--${i}-->`);
    }, 1, 7, 10));

    let cssSalt = 0;
    results.push(benchSync("web: scopeCss (cold, 50 stylesheets)", () => {
      for (let i = 0; i < 50; i++) scopeCss(sampleCss + ` /* ${cssSalt++} */`);
    }, 2, 11, 50));

    // 2c. Dexie benchmarks
    await db.entities.clear();
    const dexieRows: Entity[] = Array.from({ length: 1000 }, (_, i) => ({
      id: `st-${i}`,
      kind: "stroke",
      notebookId: `nb-${i % 10}`,
      parentId: `sec-${i % 20}`,
      data: { tool: "pen", color: "#111", size: 3, pts: [1, 2, 0.5, 0, 5, 6, 0.5, 4] },
      hlc: `${String(1700000000000 + i).padStart(13, "0")}-0000-bench`,
      deleted: i % 5 === 0 ? 1 : 0,
      dirty: i < 100 ? 1 : 0,
    }));
    results.push(await benchAsync("web: Dexie bulkPut 1000 strokes", async () => {
      await db.entities.clear();
      await db.entities.bulkPut(dexieRows);
    }, 1, 5, 1000));

    results.push(await benchAsync("web: Dexie section live strokes query (10x)", async () => {
      for (let i = 0; i < 10; i++) {
        await db.entities.where("[parentId+kind+deleted]").equals([`sec-${i}`, "stroke", 0]).toArray();
      }
    }, 2, 9, 10));

    results.push(await benchAsync("web: Dexie dirty rows scan (10x)", async () => {
      for (let i = 0; i < 10; i++) {
        await db.entities.where("dirty").equals(1).limit(100).toArray();
      }
    }, 2, 9, 10));

    console.log("\n=== WEB APP RUNTIME BENCHMARKS ===");
    for (const r of results) console.log(fmt(r));
    expect(totalJsGzip).toBeGreaterThan(0);
  });

  it("3. Bridge voice, CLI NDJSON, and visual-compiler benchmarks", async () => {
    const results: Stats[] = [];

    // 3a. speakable + nextSentences across 50 streaming deltas
    const replyFull = `Okay, let's check your inductive step carefully! Notice that $\\sum_{i=1}^{k+1} i = \\frac{k(k+1)}{2} + (k+1)$, which simplifies to $\\frac{(k+1)(k+2)}{2}$ [cite:lec03-p4]. Why did you write $k^2 + 1$ on the second line? Wait — look at the common denominator. When you factor out $(k+1)$, the remaining factor is $\\frac{k}{2} + 1$, not $k + 1$. Try rewriting that line!`;
    const deltas = Array.from({ length: 50 }, (_, i) => replyFull.slice(0, Math.ceil(((i + 1) / 50) * replyFull.length)));
    results.push(benchSync("bridge: speakable+nextSentences (50 deltas)", () => {
      let offset = 0;
      for (let i = 0; i < deltas.length; i++) {
        const text = speakable(deltas[i]);
        const r = nextSentences(text, offset, i === deltas.length - 1);
        offset = r.offset;
      }
    }, 3, 25, 50));

    // 3b. parseClaudeLine + usageOf (5,000 NDJSON lines)
    const ndjsonLines = [
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let's check " } } }),
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "your proof step. " } } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Let's check your proof step." }] } }),
      JSON.stringify({ type: "result", result: "Let's check your proof step.", usage: { input_tokens: 1200, output_tokens: 45, cache_read_input_tokens: 950, cache_creation_input_tokens: 0 } }),
    ];
    results.push(benchSync("bridge: parseClaudeLine+usageOf (4000 lines)", () => {
      for (let i = 0; i < 1000; i++) {
        for (const l of ndjsonLines) {
          const u = parseClaudeLine(l);
          if (u?.complete) usageOf(l);
        }
      }
    }, 3, 15, 4000));

    // 3c. dialogueParts + replayMessage + userMessage
    const files = [
      { path: "page.txt", text: "Mathematical Induction\n".repeat(120) },
      { path: "study.md", text: "Concept: induction\nMastery: 0.65\n".repeat(40) },
    ];
    const past = Array.from({ length: 6 }, (_, i) => ({ said: `Question ${i} about induction`, reply: `Answer ${i} guiding the student.` }));
    results.push(benchSync("bridge: dialogueParts+replay+userMsg (100x)", () => {
      for (let i = 0; i < 100; i++) {
        const { prefix, tail } = dialogueParts("Can you check my inductive step?", files);
        const msg = replayMessage(prefix, past, tail);
        userMessage(msg);
      }
    }, 3, 15, 100));

    // 3d. visual-compiler SVG compile + assertSafeSvg + rasterizeSvg
    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const annotations: AnnotationPrimitive[] = [
      { kind: "highlight", rect: [0.1, 0.2, 0.4, 0.1], color: "yellow" },
      { kind: "box", rect: [0.1, 0.2, 0.4, 0.1], color: "blue", label: "Inductive hypothesis" },
      { kind: "arrow", from: [0.6, 0.3], to: [0.5, 0.25], color: "red", label: "Check sign" },
      { kind: "callout", point: [0.2, 0.7], text: "Base case n=0", color: "accent" },
    ];
    results.push(benchSync("bridge: compileAnnotationSvg+assertSafe (500x)", () => {
      for (let i = 0; i < 500; i++) {
        const svg = compileAnnotationSvg({ width: 800, height: 600, href: `data:image/png;base64,${tinyPngB64}`, annotations });
        assertSafeSvg(svg);
      }
    }, 3, 15, 500));

    const svgSample = compileAnnotationSvg({ width: 800, height: 600, href: `data:image/png;base64,${tinyPngB64}`, annotations });
    results.push(await benchAsync("bridge: rasterizeSvg 800x600 (@resvg/resvg-js)", async () => {
      const out = await rasterizeSvg(svgSample);
      if (!out) throw new Error("resvg missing");
    }, 1, 5, 1));

    console.log("\n=== BRIDGE BENCHMARKS ===");
    for (const r of results) console.log(fmt(r));
    expect(statSync(join(process.cwd(), "bridge/transcribe.py")).size).toBeGreaterThan(0);
  });
});
