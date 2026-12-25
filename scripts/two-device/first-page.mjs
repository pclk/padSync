// How long from Process on the Mac to the first study page on the iPad, stage by stage.
//
//   node scripts/two-device/with-worker.mjs -- node scripts/two-device/first-page.mjs
//
// A made-up course of one week (a slide deck and a textbook, both generated here) goes through the
// real web app, a private Worker and the real bridge process. The only stand-in is the model: a
// `claude` that answers after a fixed wait, about a thirtieth of what real weeks took in the
// bridge's log. So the order of the stages and what waits for what are real, the model's seconds are
// not, and the iPad is a touch browser rather than the native app. No AI account or real course is
// used. Not one of the suite's scenarios: it measures, it doesn't gate.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanCourse } from "../../bridge/sources.ts";
import { BASE, createRoom, rows, until } from "./devices.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
const CODE = "MA1000";
/** Seconds each kind of model call takes. The textbook's three calls differ, as they did in the log. */
const TAKES = { plan: 0.5, assign: 0.5, write: 11, summary: 1, check: 2, picks: [3.5, 4.5, 4.7], look: 5, other: 0.5 };

// ── The course's files ─────────────────────────────────────────────────────────────────────

const latin = (s) => s.replace(/[\\()]/g, "\\$&");

/** A PDF of text pages with bookmarks, `size` points wide and tall, each with a `drawing` under its text if asked. */
function book(pages, { size: [w, h], font, toc = [], drawing = false }) {
  const objects = [];
  const put = (body) => objects.push(body);
  const pageId = (i) => 4 + i * 2;
  const tocId = 4 + pages.length * 2;
  put(`<< /Type /Catalog /Pages 2 0 R ${toc.length ? `/Outlines ${tocId} 0 R` : ""} >>`);
  put(`<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  put("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const [i, lines] of pages.entries()) {
    const text = `BT /F1 ${font} Tf ${font * 1.35} TL 48 ${h - 56} Td ${lines.map((l) => `(${latin(l)}) Tj T*`).join(" ")} ET${drawing ? " 3 w 80 60 m 80 300 l 420 300 l S 80 60 m 250 200 l 420 90 l S" : ""}`;
    put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${pageId(i) + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    put(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  if (toc.length) {
    put(`<< /Type /Outlines /First ${tocId + 1} 0 R /Last ${tocId + toc.length} 0 R /Count ${toc.length} >>`);
    for (const [i, t] of toc.entries()) put(`<< /Title (${latin(t.title)}) /Parent ${tocId} 0 R /Dest [${pageId(t.page - 1)} 0 R /Fit]${i ? ` /Prev ${tocId + i} 0 R` : ""}${i < toc.length - 1 ? ` /Next ${tocId + i + 2} 0 R` : ""} >>`);
  }
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

const TOPICS = [
  { id: "C1.1", label: "Linear systems", says: "A linear system has no solution, exactly one solution or infinitely many solutions." },
  { id: "C1.2", label: "Row reduction", says: "Elementary row operations do not change the solution set of an augmented matrix." },
  { id: "C1.3", label: "Vector equations", says: "A vector equation has a solution when the target vector is a combination of the columns." },
];
const statement = (n) => `Theorem 1.${n}.1 ${TOPICS[n - 1].says}`;

function writeCourse(folder) {
  mkdirSync(path.join(folder, "Week 1"), { recursive: true });
  mkdirSync(path.join(folder, "Textbooks"), { recursive: true });
  const slides = [];
  for (const [i, t] of TOPICS.entries()) slides.push(
    [t.label, statement(i + 1), "The lecture states this result and uses it in every later week."],
    [`${t.label}: worked example`, `Take x + y = ${i + 3} and x - y = ${i + 1}.`, `Adding the equations gives x = ${i + 2} and then y = 1.`]);
  writeFileSync(path.join(folder, "Week 1", "Lecture 1.pdf"), book(slides, { size: [960, 540], font: 26, drawing: true }));
  // Twenty full pages to a section, so each of the week's three sections is a call of its own.
  const filler = ["consider", "coefficients", "columns", "pivot", "augmented", "variables", "echelon", "scalars", "consistent", "homogeneous", "parametric", "span"];
  const pages = Array.from({ length: 100 }, (_, i) => {
    const at = i - 4, section = Math.floor(at / 20) + 1, within = at % 20;
    if (at < 0) return ["Elementary Linear Algebra", "Front matter"];
    if (section > 3) return Array.from({ length: 45 }, (_, l) => `Determinants and eigenvalues ${i}.${l}: characteristic polynomial, cofactor expansion, diagonalisation.`);
    return [`Section 1.${section} ${TOPICS[section - 1].label}`, ...(within ? [] : [statement(section)]),
      ...Array.from({ length: 50 }, (_, l) => `${l + 1}. ${TOPICS[section - 1].label} ${i}.${l}: ${Array.from({ length: 7 }, (_, k) => filler[(i * 7 + l * 5 + k * 3) % filler.length]).join(" ")}.`)];
  });
  const toc = [...TOPICS.map((t, i) => ({ title: `1.${i + 1} ${t.label}`, page: 5 + i * 20 })), { title: "2.1 Determinants", page: 65 }, { title: "2.2 Eigenvalues", page: 85 }];
  writeFileSync(path.join(folder, "Textbooks", "Elementary Linear Algebra.pdf"), book(pages, { size: [612, 792], font: 9, toc }));
}

// ── The model ──────────────────────────────────────────────────────────────────────────────

/** `claude -p` that answers every task the pipeline sets, after its wait, and logs when. */
const fakeClaude = (log) => `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("9.9.9 (Fake Claude)"); process.exit(0); }
for await (const _ of process.stdin);
const TAKES = ${JSON.stringify(TAKES)}, TOPICS = ${JSON.stringify(TOPICS)};
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const has = (f) => fs.existsSync(f);
const said = (text) => ({ text, cite: ["s1"] });
let kind = "other", file = "", answer = {}, takes = TAKES.other;
if (has("book-sections.json")) {
  const { sections } = read("book-sections.json");
  kind = "textbook pick"; file = "book.json";
  takes = Math.max(...sections.map((s) => TAKES.picks[Number(s.section.split(".")[1]) - 1] ?? TAKES.other));
  const topic = (s) => TOPICS[Number(s.section.split(".")[1]) - 1].id;
  answer = {
    parts: sections.map((s) => ({ concept: topic(s), kind: "proof", title: "Proof for " + s.title, why: "The slides only state it.", from: [{ page: s.pages[0].page, a: 1, b: 8 }] })),
    pages: Object.fromEntries(sections.map((s) => [topic(s), s.pages.map((p) => p.page)])),
  };
} else if (has("parts.json")) {
  kind = "textbook check"; file = "looked.json"; takes = TAKES.look;
  answer = { parts: Object.fromEntries(read("parts.json").parts.map((p) => [p.part, {}])), reject: [] };
} else if (has("claims.json")) {
  kind = "writing check"; file = "verdict.json"; takes = TAKES.check;
  answer = { accept: read("claims.json").claims.map((c) => c.key), reject: [] };
} else if (has("hints.json")) {
  kind = "place slides"; file = "matches.json"; takes = TAKES.assign;
  answer = { matches: read("hints.json").hints.map(({ page }) => ({ page, topics: [TOPICS[Math.floor((page - 1) / 2)].id] })) };
} else if (has("inventory.json")) {
  kind = "source plan"; file = "plan.json"; takes = TAKES.plan;
  answer = { strategy: "Read the lecture", criteria: ["Results"], files: read("inventory.json").candidates.map(({ slot }) => ({ slot, use: "read", reason: "Core lecture" })) };
} else if (has("concepts.json")) {
  kind = "writing"; file = "composed.json"; takes = TAKES.write;
  const slide = Object.fromEntries((has("pages.json") ? read("pages.json") : []).flat().filter((p) => p?.pageIndex).map((p) => [p.pageIndex, p.id ?? p.cite ?? p.source]));
  answer = Object.fromEntries(TOPICS.map((t, i) => {
    const cite = [slide[1 + i * 2] ?? "s" + (1 + i * 2)];
    return ["R" + (i + 1), {
      title: t.label, concepts: [t.id],
      body: [{ t: "say", text: t.says, cite }, { t: "say", text: "The lecture uses this result in every later week.", cite },
        { t: "say", origin: "derived", question: "Prove that x + y = " + (i + 3) + " and x - y = " + (i + 1) + " have exactly one solution.", text: "Suppose both equations hold. Adding them gives 2x = " + (2 * i + 4) + ", therefore x = " + (i + 2) + " and y = 1, as required.", cite: [slide[2 + i * 2] ?? "s" + (2 + i * 2)] }],
      recall: [{ q: "What does the lecture state about " + t.label.toLowerCase() + "?", a: t.says, cite }],
      preview: { text: t.says, cite }, prequestion: { q: "What do you expect of " + t.label.toLowerCase() + "?", a: t.says, cite },
    }];
  }));
} else if (has("week.json")) {
  kind = "summary"; file = "week.json"; takes = TAKES.summary;
  const cite = TOPICS.map((t) => t.id);
  answer = { summary: { text: "This week solves linear systems by row reduction.", cite }, why: { text: "Every later week uses it.", cite }, oneIdea: { text: TOPICS[1].says, cite: [cite[1]] } };
}
const from = Date.now();
await new Promise((r) => setTimeout(r, takes * 1000));
if (file) fs.writeFileSync("out/" + file, JSON.stringify(answer));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, from, to: Date.now(), files: fs.readdirSync(".").slice(0, 12) }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: file ? "ok" : "{}", usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");
`;

// ── The run ────────────────────────────────────────────────────────────────────────────────

const notebooks = (page) => page.evaluate(() => new Promise((ok, fail) => {
  const r = indexedDB.open("padsync");
  r.onerror = () => fail(r.error);
  r.onsuccess = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains("entities")) { db.close(); return ok([]); }
    const q = db.transaction("entities", "readonly").objectStore("entities").getAll();
    q.onsuccess = () => { db.close(); ok(q.result.filter((x) => x.kind === "notebook" && !x.deleted && x.data.doc).map((x) => ({ id: x.id, doc: x.data.doc }))); };
    q.onerror = () => { db.close(); fail(q.error); };
  };
}));

const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "padsync-first-page-")));
const callLog = path.join(temp, "calls.jsonl"), bridgeLog = path.join(temp, "bridge.log");
const at = {};
const mark = (name, when = Date.now()) => { at[name] ??= when; };
let bridge, room, close, shots = {};
try {
  const root = path.join(temp, "Courses"), tmp = path.join(temp, "tmp"), claude = path.join(temp, "claude.mjs");
  mkdirSync(tmp);
  writeCourse(path.join(root, CODE));
  writeFileSync(claude, fakeClaude(callLog));
  chmodSync(claude, 0o755);
  const scan = await scanCourse(CODE, { root });

  room = await createRoom("first-page", { base: BASE });
  const post = (url, body, bearer) => room.api(url, { method: "POST", bearer, body: JSON.stringify(body) });
  const t = Date.now(), course = `first-${t}`;
  await post("/api/sync", { since: 0, events: [], changes: [
    { id: course, kind: "folder", notebookId: course, parentId: "", deleted: 0, hlc: `${t}-0001-seed`, data: {
      name: "Linear Algebra", createdAt: t, course: { code: CODE, weeks: [{ n: 1, title: "Linear systems" }],
        concepts: [{ id: "C1", label: "Systems of equations", week: 1 }, ...TOPICS.map(({ id, label }) => ({ id, label, week: 1, parent: "C1" }))] } } },
    ...scan.files.map((f, i) => ({ id: `${course}-${i}`, kind: "source", notebookId: course, parentId: "", deleted: 0, hlc: `${t}-000${i + 2}-seed`, data: {
      name: path.basename(f.path), path: f.path, size: f.size, state: "new", class: f.class, origin: "folder", fingerprint: f.sha256, modifiedAt: f.mtime, addedAt: t, seenAt: t } })),
  ] });
  // Automatic would ask for a Codex model, which this bridge doesn't have.
  await room.api("/api/prefs", { method: "PUT", body: JSON.stringify({ key: "ai.pipeline", value: { agent: "claude", options: { model: "opus", effort: "high" } } }) });
  const { token } = await post("/api/tokens", { name: "First page" });
  const config = path.join(temp, "bridge.json");
  writeFileSync(config, JSON.stringify({ server: BASE, token, agents: ["claude"], claudeBin: claude, speech: false, lectern: false, calendar: false, sources: { root } }), { mode: 0o600 });
  bridge = spawn(process.execPath, [path.join(repo, "bridge/padsync-bridge.ts"), "run"], {
    // Its own HOME, so it can't see this Mac's logins or courses. uv and its Pythons are the usual ones.
    env: { ...process.env, HOME: temp, TMPDIR: tmp, UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? path.join(os.homedir(), ".cache/uv"),
      UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR ?? path.join(os.homedir(), ".local/share/uv/python"), PADSYNC_BRIDGE_CONFIG: config, PADSYNC_SERVER: "", PADSYNC_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [bridge.stdout, bridge.stderr]) s.on("data", (d) => appendFileSync(bridgeLog, d));
  assert.ok(await until(() => existsSync(bridgeLog) && /realtime: live/.test(readFileSync(bridgeLog, "utf8")), 20_000), "the bridge didn't start");

  const devices = await room.devices();
  close = devices.close;
  const { mac, ipad } = shots = devices;
  await ipad.page.goto(`${BASE}/`);
  await mac.page.goto(`${BASE}/sources?course=${course}`);
  await mac.page.getByRole("button", { name: /^Next run/ }).click({ timeout: 20_000 });
  const start = mac.page.getByRole("region", { name: "Next run" }).getByRole("button", { name: /^Process/ });
  await start.waitFor({ timeout: 20_000 });
  const asked = mac.page.waitForResponse((r) => r.url().endsWith("/api/jobs") && r.request().method() === "POST");
  mark("Process pressed");
  await start.click();
  const { job } = await (await asked).json();
  mark("job queued");

  /** What the Worker, the Mac and the iPad each have, looked at side by side until the job is over. */
  const ready = new Map();
  const seen = { worker: new Set(), mac: new Set(), ipad: new Set() };
  const shown = [];
  const kind = (doc) => (doc.endsWith("overview") ? "Overview" : "Lesson");
  const devicesHave = async (name, page) => {
    for (const nb of await notebooks(page)) if (!seen[name].has(nb.doc) && (await rows(page, nb.id, "section")).length) {
      seen[name].add(nb.doc);
      mark(`${kind(nb.doc)} on the ${name === "mac" ? "Mac" : "iPad"}`);
      if (name === "ipad" && !shown.length) {
        shown.push(nb.doc);
        await page.goto(`${BASE}/notebook?id=${nb.id}`);
        await page.getByText(TOPICS[0].says.slice(0, 40)).first().waitFor({ timeout: 20_000 });
        mark("first page readable on the iPad");
      }
    }
  };
  const over = await until(async () => {
    const [state, space] = await Promise.all([room.api(`/api/jobs/${job.id}`), room.api(`/api/jobs/${job.id}/workspace`).catch(() => null), devicesHave("mac", mac.page), devicesHave("ipad", ipad.page)]);
    if (state.job.status === "running") mark("job claimed");
    for (const r of space?.rows ?? []) if (r.key?.startsWith("page/")) {
      const page = JSON.parse(r.data);
      if (page.state === "ready" && !seen.worker.has(r.key)) { seen.worker.add(r.key); ready.set(page.page.doc, page.page.html); mark(`${kind(r.key)} ready on the Worker`); }
    }
    if (["done", "error", "cancelled"].includes(state.job.status)) mark("job done");
    return at["job done"] && (state.job.status !== "done" || (seen.ipad.size >= 2 && at["first page readable on the iPad"])) ? state.job : null;
  }, 120_000, 50);
  assert.ok(over, "the pages never reached the iPad");
  assert.equal(over.value.status, "done", over.value.error);

  const zero = at["Process pressed"];
  const calls = readFileSync(callLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.from >= zero && c.kind !== "other");
  const secs = (ms) => Math.round(ms / 100) / 10;
  const stages = [
    ...Object.entries(at).map(([name, when]) => ({ at: secs(when - zero), name })),
    ...calls.map((c) => ({ at: secs(c.from - zero), name: `  model: ${c.kind}, ${secs(c.to - c.from)} s` })),
  ].sort((a, b) => a.at - b.at);
  for (const s of stages) console.log(`${s.at.toFixed(1).padStart(6)} s  ${s.name}`);
  const result = JSON.parse(over.value.resultFiles?.find((f) => f.path === "result.json")?.text ?? "{}");
  // A page sent before the end must be the one the run ends with, or the Mac would ask you to review a change.
  for (const page of result.pages) assert.equal(ready.get(page.doc), page.html, `${page.doc} changed after it was sent`);
  if (result.warnings?.length) console.log(`warnings: ${result.warnings.join(" | ")}`);
  console.log(JSON.stringify({ firstPageOnIpad: secs(Math.min(at["Overview on the iPad"], at["Lesson on the iPad"]) - zero), readable: secs(at["first page readable on the iPad"] - zero), lessonOnIpad: secs(at["Lesson on the iPad"] - zero), jobDone: secs(at["job done"] - zero), modelCalls: calls.length }));
} catch (e) {
  if (process.env.SHOTS) for (const [name, d] of Object.entries({ mac: shots.mac, ipad: shots.ipad })) await d?.page.screenshot({ path: `${process.env.SHOTS}/first-page-${name}.png` }).catch(() => {});
  for (const f of [callLog, bridgeLog]) if (existsSync(f)) console.error(`${path.basename(f)}:\n${readFileSync(f, "utf8").slice(-4000)}`);
  throw e;
} finally {
  await close?.().catch(() => {});
  await room?.close().catch(() => {});
  if (bridge && bridge.exitCode === null) {
    const gone = new Promise((r) => bridge.once("exit", r));
    bridge.kill("SIGTERM");
    await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
    if (bridge.exitCode === null) bridge.kill("SIGKILL");
  }
  if (process.env.KEEP) console.error(`kept ${temp}`);
  else rmSync(temp, { recursive: true, force: true });
}
