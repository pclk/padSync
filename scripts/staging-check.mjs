#!/usr/bin/env node
// FT-010: staging sign-in, storage and course-service checks, every one labelled with whether it
// contacted a live service or a fixture.
//
//   node scripts/staging-check.mjs --fixtures-only            offline: expired Canvas/Panopto access, provider down
//   PADSYNC_STAGING_URL=https://… PADSYNC_STAGING_SESSION=… node scripts/staging-check.mjs [--report out.json]
//
// Live checks need a staging Worker + R2 (docs/developer/12-testing-and-operations.md) and a session cookie value for its
// allowed test login (sign in once in a browser, copy padsync_session). Course checks run when
// CANVAS_BASE, CANVAS_TOKEN, CANVAS_COURSE (an id) and CANVAS_EXPECT (a file name it must find) are
// set, and PANOPTO_FOLDER_URL + PANOPTO_BROWSER or PANOPTO_COOKIES (+ PANOPTO_EXPECT, a title);
// otherwise they are reported as skipped. Tokens and cookies are never printed (bridge/lib.ts maskToken).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const fixturesOnly = args.includes("--fixtures-only");
const reportPath = args.includes("--report") ? args[args.indexOf("--report") + 1] : null;
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const ledger = [];
const mask = (t) => (t && t.length > 12 ? `${t.slice(0, 8)}…${t.slice(-4)}` : "****");
const record = (e) => {
  ledger.push(e);
  console.log(`${e.status === "pass" ? "✓" : e.status === "skipped" ? "–" : "✗"} [${e.target}] ${e.name}${e.detail ? ` (${e.detail})` : ""}`);
};

// --- Fixtures: always ------------------------------------------------------------------------
function fixtures() {
  const out = path.join(mkdtempSync(path.join(tmpdir(), "staging-fixtures-")), "vitest.json");
  try {
    execFileSync("npx", ["vitest", "run", "tests/ft010-provider-fixtures.test.ts", "--reporter=json", `--outputFile=${out}`], { cwd: repo, stdio: "ignore" });
  } catch { /* failures are in the report */ }
  const json = JSON.parse(execFileSync("cat", [out], { encoding: "utf8" }));
  for (const file of json.testResults) {
    for (const t of file.assertionResults) {
      record({ id: `fixture:${t.title.slice(0, 40)}`, name: t.title, target: "fixture", endpointOrStub: "tests/ft010-provider-fixtures.test.ts (stubbed fetch / yt-dlp)", status: t.status === "passed" ? "pass" : "fail", detail: t.failureMessages?.[0]?.split("\n")[0] ?? "" });
    }
  }
}

// --- Live: when configured --------------------------------------------------------------------
async function live() {
  const base = process.env.PADSYNC_STAGING_URL?.replace(/\/+$/, "");
  const session = process.env.PADSYNC_STAGING_SESSION;
  const skip = (id, name, why) => record({ id, name, target: "live-service", endpointOrStub: base ?? "(not configured)", status: "skipped", detail: why });
  if (!base || !session) {
    for (const [id, name] of [["live:signin", "GitHub sign-in session accepted"], ["live:signout", "signed-out requests refused"], ["live:pdf", "PDF via R2 on two clients"]]) skip(id, name, "PADSYNC_STAGING_URL / PADSYNC_STAGING_SESSION not set");
  } else {
    const as = (cookie) => ({ cookie: cookie ? `padsync_session=${cookie}` : "" });
    const status = await (await fetch(`${base}/api/status`, { headers: as(session) })).json().catch(() => ({}));
    record({ id: "live:signin", name: "GitHub sign-in session accepted", target: "live-service", endpointOrStub: `${base}/api/status`, status: status.authed ? "pass" : "fail", detail: `login ${status.login ?? "none"}, session ${mask(session)}` });
    const out = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: as(session) });
    const cleared = /padsync_session=;|Max-Age=0/i.test(out.headers.get("set-cookie") ?? "");
    const anon = await fetch(`${base}/api/sync-config`);
    record({ id: "live:signout", name: "sign-out clears the cookie and signed-out requests are refused", target: "live-service", endpointOrStub: `${base}/api/auth/logout, /api/sync-config`, status: out.status === 204 && cleared && anon.status === 401 ? "pass" : "fail", detail: `logout ${out.status}, cleared ${cleared}, signed-out ${anon.status}` });

    // A PDF uploaded by "client A", fetched by "client B" (its own request, same account).
    const pdf = Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% staging check ${Date.now()}\n%%EOF\n`);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    let id = null;
    try {
      const create = await fetch(`${base}/api/pdfs`, { method: "POST", headers: { ...as(session), "content-type": "application/json" }, body: JSON.stringify({ action: "create", notebookId: `staging-check-${Date.now()}`, name: "staging-check.pdf", size: pdf.length, pageCount: 1, sha256 }) });
      const made = await create.json();
      id = made.id;
      for (const [i, url] of made.urls.entries()) {
        const put = await fetch(new URL(url, base), { method: "PUT", body: pdf.subarray(i * 8 * 1024 * 1024, (i + 1) * 8 * 1024 * 1024) });
        if (!put.ok) throw new Error(`part ${i + 1}: ${put.status}`);
      }
      const done = await fetch(`${base}/api/pdfs`, { method: "POST", headers: { ...as(session), "content-type": "application/json" }, body: JSON.stringify({ action: "complete", id }) });
      if (!done.ok) throw new Error(`complete: ${done.status}`);
      const meta = await (await fetch(`${base}/api/pdfs?id=${id}`, { headers: as(session) })).json();
      const bytes = Buffer.from(await (await fetch(new URL(meta.url, base))).arrayBuffer());
      const got = createHash("sha256").update(bytes).digest("hex");
      record({ id: "live:pdf", name: "PDF uploaded on client A reads back on client B with the same SHA-256", target: "live-service", endpointOrStub: `${base}/api/pdfs (R2)`, status: got === sha256 ? "pass" : "fail", detail: `${bytes.length} bytes, sha256 ${got.slice(0, 12)}…` });
    } catch (e) {
      record({ id: "live:pdf", name: "PDF uploaded on client A reads back on client B with the same SHA-256", target: "live-service", endpointOrStub: `${base}/api/pdfs (R2)`, status: "fail", detail: String(e.message ?? e) });
    } finally {
      // Its notebook never existed: the sweep removes it; an unfinished upload is aborted now.
      if (id) await fetch(`${base}/api/pdfs`, { method: "POST", headers: { ...as(session), "content-type": "application/json" }, body: JSON.stringify({ action: "abort", id }) }).catch(() => {});
      await fetch(`${base}/api/pdfs`, { method: "POST", headers: { ...as(session), "content-type": "application/json" }, body: JSON.stringify({ action: "sweep" }) }).catch(() => {});
    }
  }

  // Course services, read-only, into a throwaway folder.
  const { CANVAS_BASE, CANVAS_TOKEN, CANVAS_COURSE, CANVAS_EXPECT, PANOPTO_FOLDER_URL, PANOPTO_BROWSER, PANOPTO_COOKIES, PANOPTO_EXPECT } = process.env;
  const dir = mkdtempSync(path.join(tmpdir(), "staging-course-"));
  try {
    if (CANVAS_BASE && CANVAS_TOKEN && CANVAS_COURSE) {
      const { pullCanvas } = await import("../bridge/canvas.ts");
      const r = await pullCanvas({ base: CANVAS_BASE, token: CANVAS_TOKEN, courses: { TEST: CANVAS_COURSE } }, "TEST", path.join(dir, "TEST"));
      const found = !CANVAS_EXPECT || r.downloaded.some((p) => p.endsWith(CANVAS_EXPECT));
      record({ id: "live:canvas", name: "Canvas finds the test course's known file", target: "live-service", endpointOrStub: `${CANVAS_BASE}/api/v1/courses/${CANVAS_COURSE}`, status: !r.errors.length && r.files > 0 && found ? "pass" : "fail", detail: `${r.files} files, ${r.errors.length} errors, token ${mask(CANVAS_TOKEN)}` });
    } else skip("live:canvas", "Canvas finds the test course's known file", "CANVAS_BASE / CANVAS_TOKEN / CANVAS_COURSE not set");
    if (PANOPTO_FOLDER_URL && (PANOPTO_BROWSER || PANOPTO_COOKIES)) {
      const { authArgs, explain, ytdlp } = await import("../bridge/panopto.ts");
      const cfg = { browser: PANOPTO_BROWSER, cookies: PANOPTO_COOKIES };
      const r = await ytdlp()(["--flat-playlist", "-J", ...authArgs(cfg), PANOPTO_FOLDER_URL], {});
      const entries = r.code === 0 ? JSON.parse(r.stdout).entries ?? [] : [];
      const found = !PANOPTO_EXPECT || entries.some((e) => (e.title ?? "").includes(PANOPTO_EXPECT));
      record({ id: "live:panopto", name: "Panopto lists the test folder's known recording", target: "live-service", endpointOrStub: PANOPTO_FOLDER_URL.replace(/[?#].*$/, ""), status: r.code === 0 && entries.length && found ? "pass" : "fail", detail: r.code === 0 ? `${entries.length} recordings` : explain(r.stderr, cfg) });
    } else skip("live:panopto", "Panopto lists the test folder's known recording", "PANOPTO_FOLDER_URL / PANOPTO_BROWSER or PANOPTO_COOKIES not set");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

fixtures();
if (!fixturesOnly) await live();
const failed = ledger.filter((e) => e.status === "fail").length;
const livePassed = ledger.filter((e) => e.target === "live-service" && e.status === "pass").length;
console.log(`\n${ledger.length} checks: ${livePassed} contacted live services and passed, ${ledger.filter((e) => e.target === "fixture").length} fixtures, ${ledger.filter((e) => e.status === "skipped").length} skipped, ${failed} failed`);
if (reportPath) writeFileSync(reportPath, JSON.stringify({ at: new Date().toISOString(), checks: ledger }, null, 1));
if (failed) process.exitCode = 1;
