import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT, buildBundle } from "@/lib/context";
import { parseReturnedNotebook } from "@/lib/roundtrip";
import { PNG_DATA_URL, workerApi, type WorkerApi } from "./helpers/worker-api";

// The real bridge CLI, as a separate process, talking HTTP to the Worker's routes and running a fake
// `claude` that behaves like `claude -p --output-format stream-json`. There is no room socket here,
// so the bridge polls; tests/worker-api-bridge-e2e.test.ts covers being woken over the socket.

const FAKE_CLAUDE = `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("9.9.9 (Fake Claude)"); process.exit(0); }
const fs = await import("node:fs");
let prompt = "";
for await (const c of process.stdin) prompt += c;
// With images the prompt is one stream-json user message (--input-format stream-json).
let images = 0;
if (process.argv.includes("--input-format")) {
  const content = JSON.parse(prompt).message.content;
  images = content.filter((c) => c.type === "image" && c.source.data).length;
  prompt = content.filter((c) => c.type === "text").map((c) => c.text).join("");
}
const sawImage = fs.existsSync("section.png") && fs.readFileSync("section.png").subarray(1, 4).toString() === "PNG";
const sawContext = fs.existsSync("context.md") && fs.readFileSync("context.md", "utf8").includes("Evaluate");
const byPath = prompt.includes("\`" + process.cwd() + "/section.png\`") && !prompt.includes("base64");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init" });
if (prompt.includes("study fixture") || prompt.includes("subagent-results.md")) {
  let result = "Reviewer checked the draft";
  if (prompt.includes("Prepare a summary")) result = "Practice questions ready";
  else if (prompt.includes("subagent-results.md")) result = "Study follow-up delivered";
  else if (process.argv.includes("--mcp-config")) {
    const env = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]).mcpServers.padsync.env;
    const response = await fetch(env.PADSYNC_HARNESS_URL, { method: "POST", headers: { authorization: "Bearer " + env.PADSYNC_HARNESS_TOKEN },
      body: JSON.stringify({tool: "search_library", args: {query:"study fixture"}}) });
    const found = await response.json();
    result = [env.PADSYNC_STUDY_TOOLS, prompt.includes("inline Markdown links"), found.text.includes("notebooks")].join(" ");
  }
  out({ type: "result", subtype: "success", is_error: false, result });
  process.exit(0);
}
// A pipeline task (bridge/pipeline.ts): quote the file's first real line under the tree's second concept.
if (fs.existsSync("source.txt")) {
  if (process.argv.includes("exhausted") || process.argv.includes("opus")) {
    out({ type: "result", subtype: "error", is_error: true, result: "You've hit your limit" });
    process.exit(1);
  }
  const tree = JSON.parse(fs.readFileSync("concepts.json", "utf8"));
  const line = fs.readFileSync("source.txt", "utf8").split("\\n").find((l) => l.length > 20 && !l.startsWith("---"));
  fs.writeFileSync("out/units.json", JSON.stringify({ units: [{ kind: "passage", concepts: [tree[1].id], title: "From the fake", quote: line }, { kind: "passage", concepts: [tree[1].id], quote: "Not in the file at all." }] }));
  out({ type: "result", subtype: "success", is_error: false, result: "ok",
    usage: { input_tokens: 10, cache_read_input_tokens: 8, output_tokens: 2 } });
  process.exit(0);
}
if (fs.existsSync("week.json")) {
  fs.writeFileSync("out/commentary.json", "{}");
  out({ type: "result", subtype: "success", is_error: false, result: "ok" });
  process.exit(0);
}
if (fs.existsSync("notebook.json")) {
  // Bundle job: edit a copy into out/, as the prompt asks. Also try to smuggle a link out.
  if (prompt.includes("FAIL")) { console.error("agent blew up"); process.exit(3); }
  const nb = JSON.parse(fs.readFileSync("notebook.json", "utf8"));
  nb.sections[0].title = "Edited by AI";
  nb.sections.push({ title: "Extra practice", blocks: [{ type: "markdown", text: "Try $x^2$." }] });
  fs.writeFileSync("out/notebook.json", JSON.stringify(nb));
  fs.writeFileSync("out/notes.md", "# Summary");
  fs.symlinkSync("/etc/hosts", "out/link.md");
  const tools = process.argv[process.argv.indexOf("--tools") + 1];
  const listed = prompt.includes("\`" + process.cwd() + "/notebook.md\`") && !prompt.includes("Edited");
  const inline = prompt.includes('<file path="notebook.md">') && prompt.includes("Evaluate");
  if (prompt.includes("HANG")) await new Promise((r) => setTimeout(r, 60000));
  out({ type: "result", subtype: "success", is_error: false, result: "tools=" + tools + " listed=" + listed + " mode=" + process.argv[process.argv.indexOf("--permission-mode") + 1] + " inline=" + inline + " images=" + images });
  process.exit(0);
}
out({ type: "assistant", message: { content: [{ type: "text", text: "Checking line 3" }] } });
if (prompt.includes("HANG")) await new Promise((r) => setTimeout(r, 60000));
const holdFile = __HOLD_STREAM__;
if (holdFile) {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(holdFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}
out({ type: "result", subtype: "success", is_error: false, result: "image=" + sawImage + " context=" + sawContext + " paths=" + byPath + " q=" + /My question:\\n(.*)/.exec(prompt)[1] });
`;

type JobView = { status: string; output: string; error: string | null; resultFiles: { path: string; text?: string }[] };

interface BridgeFixture {
  api: WorkerApi;
  logs: () => string;
  bridge: () => ChildProcess | null;
  setDisconnect: (value: boolean) => void;
  interceptFinish?: (update: { claimId: string; files: { text: string }[] }) => "hold" | "truncate" | undefined;
  jobTmp: () => string;
  leftovers: () => Promise<string[]>;
  startBridge: (extra?: Record<string, unknown>, opts?: { holdStream?: boolean }) => Promise<string>;
  respawnBridge: () => ChildProcess;
  releaseStream: () => Promise<void>;
  ask: (question: string) => Promise<string>;
  askBundle: (question: string, files: unknown[]) => Promise<string>;
  job: (id: string) => Promise<JobView>;
  cancel: (id: string) => Promise<unknown>;
  revokeAll: () => unknown;
  waitFor: <T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms?: number) => Promise<T>;
  tempDir: (prefix: string) => Promise<string>;
}

async function withBridgeFixture<R>(run: (f: BridgeFixture) => Promise<R>): Promise<R> {
  const api = await workerApi();
  let logs = "";
  let disconnect = false;
  const state: { bridge: ChildProcess | null } = { bridge: null };
  let jobTmp = "";
  let holdFile = "";
  let lastEnv: NodeJS.ProcessEnv = process.env;
  const dirs: string[] = [];

  const server = createServer(async (inReq, out) => {
    if (disconnect) { inReq.socket.destroy(); return; }
    const chunks: Buffer[] = [];
    for await (const c of inReq) chunks.push(c as Buffer);
    const update = fixture.interceptFinish && /^\/api\/bridge\/jobs\/[^/]+$/.test(inReq.url!) && JSON.parse(Buffer.concat(chunks).toString());
    const fault = update?.status === "done" && fixture.interceptFinish?.(update);
    if (fault === "hold") return; // Wait for a simulated power loss before commit.
    const res = await api.fetch(new URL(inReq.url!, base).href, {
      method: inReq.method,
      headers: inReq.headers as Record<string, string>,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    if (fault === "truncate") out.writeHead(200).end('{"status":');
    else out.writeHead(res.status, Object.fromEntries(res.headers)).end(Buffer.from(await res.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const tempDir = async (prefix: string) => {
    const d = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  const spawnBridge = () => {
    const child = spawn(process.execPath, [join(__dirname, "..", "bridge", "padsync-bridge.ts"), "run"], {
      env: lastEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (d) => (logs += d));
    child.stderr!.on("data", (d) => (logs += d));
    state.bridge = child;
    return child;
  };

  const fixture: BridgeFixture = {
    api,
    logs: () => logs,
    bridge: () => state.bridge,
    setDisconnect: (value) => { disconnect = value; },
    jobTmp: () => jobTmp,
    leftovers: async () => (await readdir(jobTmp)).filter((n) => n.startsWith("padsync-job-")),
    tempDir,
    startBridge: async (extra = {}, opts = {}) => {
      const { token } = await api.token("e2e");
      const dir = await tempDir("padsync-e2e-");
      holdFile = opts.holdStream ? join(dir, "release-stream") : "";
      const fakeClaude = join(dir, "fake-claude.mjs");
      await writeFile(fakeClaude, FAKE_CLAUDE.replace("__HOLD_STREAM__", JSON.stringify(holdFile)));
      await chmod(fakeClaude, 0o755);
      // The bridge's os.tmpdir(), so the test can see every job directory it creates.
      jobTmp = join(await realpath(dir), "tmp");
      await mkdir(jobTmp);
      const cfg = join(dir, "bridge.json");
      await writeFile(cfg, JSON.stringify({ server: base, token, agents: ["claude"], claudeBin: fakeClaude, speech: false, ...extra }), { mode: 0o600 });
      lastEnv = {
        ...process.env,
        TMPDIR: jobTmp,
        HOME: dir,
        PADSYNC_BRIDGE_CONFIG: cfg,
        PADSYNC_SERVER: "",
        PADSYNC_TOKEN: "",
        PADSYNC_BRIDGE_POLL_MS: "25",
        PADSYNC_BRIDGE_FOLLOW_UP_POLL_MS: "20",
        PADSYNC_BRIDGE_FLUSH_MS: "15",
        PADSYNC_BRIDGE_HEARTBEAT_MS: "40",
        PADSYNC_BRIDGE_FINAL_RETRY_MS: "25",
        PADSYNC_BRIDGE_RETRY_MS: "50",
        PADSYNC_BRIDGE_PROGRESS_MS: "25",
      };
      spawnBridge();
      return token;
    },
    respawnBridge: spawnBridge,
    releaseStream: async () => { if (holdFile) await writeFile(holdFile, ""); },
    ask: async (question) =>
      (await api.call("POST", "/api/jobs", { notebookId: "nb", sectionId: "s", agent: "claude", question, context: "Evaluate $x$", image: PNG_DATA_URL })).body.job.id as string,
    askBundle: async (question, files) => {
      const res = await api.call("POST", "/api/jobs", { notebookId: "nb", sectionId: "s", agent: "claude", question, files, options: { allowEdits: true } });
      expect(res.status).toBe(201);
      return res.body.job.id as string;
    },
    job: async (id) => (await api.call("GET", `/api/jobs/${id}`)).body.job as JobView,
    cancel: (id) => api.call("POST", `/api/jobs/${id}/cancel`),
    revokeAll: () => api.sql("update device_tokens set revoked_at = ?", Date.now()),
    waitFor: async <T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> => {
      const end = Date.now() + ms;
      for (;;) {
        const v = await fn();
        if (ok(v)) return v;
        if (Date.now() > end) throw new Error(`timed out; last=${JSON.stringify(v)}\nbridge logs:\n${logs}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  };

  try {
    return await run(fixture);
  } finally {
    const child = state.bridge;
    state.bridge = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGKILL");
      await exited;
    }
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    for (const d of dirs) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

describe.concurrent("bridge end to end", () => {
  it("routes a cited chat, runs the library tool, verifies and hands off a study pack", () => withBridgeFixture(async (f) => {
    await f.startBridge();
    await f.api.call("PUT", "/api/prefs", { key: "ai.subagents", value: { library: true, verify: true, autoRoute: true } });
    const { thread } = (await f.api.call("POST", "/api/chat/threads", { notebookId: "nb", agent: "claude" })).body;
    const url = "/api/chat/threads/" + thread.id;
    const send = (question: string) => f.api.call("POST", url + "/turns", { question, files: [], uploads: [], options: { webSearch: true } });
    const turns = async () => (await f.api.call("GET", url)).body.turns as { status: string; output: string }[];
    await send("Prove the study fixture");
    const [first] = await f.waitFor(turns, rows => rows[0]?.status === "done");
    expect(first.output).toContain("Routed to");
    expect(first.output).toContain("search_library true true");
    expect(first.output).toContain("Reviewer checked the draft");
    await send("/study study fixture");
    const rows = await f.waitFor(turns, rows => rows[2]?.status === "done");
    expect(rows[1].output).toContain("Study task started");
    expect(rows[2].output).toBe("Practice questions ready");
    await send("/research study fixture");
    const research = await f.waitFor(turns, turns => turns[3]?.status === "done");
    expect(research[3].output).toContain("No source links were returned");
  }), 25000);

  it("claims a job, runs the agent with the section files, streams, and completes", () => withBridgeFixture(async (f) => {
    await f.startBridge({}, { holdStream: true });
    const id = await f.ask("Is line 3 right?");
    const streaming = await f.waitFor(() => f.job(id), (j) => j.status === "running" && j.output.includes("Checking line 3"));
    expect(streaming.output).toBe("Checking line 3");
    await f.releaseStream();
    const done = await f.waitFor(() => f.job(id), (j) => j.status === "done");
    expect(done.output).toBe("image=true context=true paths=true q=Is line 3 right?");
    expect(await f.leftovers()).toEqual([]);
    expect(f.logs()).not.toMatch(/psd_[A-Za-z0-9_-]{20,}/); // never logs the full token
  }));

  it("runs Update sources: scans the course folder and returns the list, with no agent", () => withBridgeFixture(async (f) => {
    const root = await f.tempDir("padsync-courses-");
    await mkdir(join(root, "CS1231S", "Week 5"), { recursive: true });
    await writeFile(join(root, "CS1231S", "Week 5", "L09 notes.pdf"), "notes");
    await writeFile(join(root, "CS1231S", "Syllabus.pdf"), "syllabus");
    await f.startBridge({ sources: { root } });
    const res = await f.api.call("POST", "/api/jobs", { kind: "sources", notebookId: "course", agent: "claude", question: JSON.stringify({ course: "CS1231S" }) });
    expect(res.status).toBe(201);
    const done = await f.waitFor(() => f.job(res.body.job.id), (j) => j.status === "done");
    const scan = JSON.parse(done.output);
    expect(scan).toMatchObject({ version: 1, course: "CS1231S", found: true });
    expect(scan.files.map((x: { path: string; class: string }) => [x.path, x.class])).toEqual([["Syllabus.pdf", "admin"], ["Week 5/L09 notes.pdf", "readable"]]);
    expect(await f.leftovers()).toEqual([]);
  }));

  it.each([false, true])("returns checked pages through the real bridge (ordered quota fallback: %s)", (limited) => withBridgeFixture(async (f) => {
    const root = await f.tempDir("padsync-courses-");
    const text = "Week 5 notes\nAn equivalence relation is reflexive, symmetric and transitive.\n";
    await mkdir(join(root, "CS1231S", "Week 5"), { recursive: true });
    await writeFile(join(root, "CS1231S", "Week 5", "notes.md"), text);
    await f.startBridge({ sources: { root } });
    const request = {
      version: 1, course: "CS1231S", step: "process", pictures: true,
      ...(limited ? { fallbacks: ["opus", "sonnet"].map(model => ({ agent: "claude", options: { model } })) } : {}),
      concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }], weeks: [],
      sources: [{ id: "src1", path: "Week 5/notes.md", name: "notes.md", fingerprint: createHash("sha256").update(text).digest("hex"), class: "readable", state: "new", modifiedAt: 1 }],
    };
    const res = await f.api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course", agent: "claude", options: limited ? { model: "exhausted" } : {}, question: "Process", files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
    expect(res.status).toBe(201);
    const done = await f.waitFor(() => f.job(res.body.job.id), (j) => j.status === "done" || j.status === "error");
    expect(done.status).toBe("done");
    expect(done.output).toContain("Processed 1: notes.md (1 piece)");
    if (limited) expect(f.logs().replace(/\s+/g, " ")).toMatch(/Usage limit · exhausted.*Usage resumed · using opus.*Usage limit · opus.*Usage resumed · using sonnet/);
    const full = (await f.api.call("GET", `/api/jobs/${res.body.job.id}`)).body.job;
    const result = JSON.parse(full.resultFiles[0].text);
    if (limited) expect(result.tokenUsage.fallbackModels).toEqual(["opus · claude", "sonnet · claude"]);
    expect(result.processed).toEqual([{ id: "src1", fingerprint: request.sources[0].fingerprint, units: 1, dropped: 1, events: 0 }]);
    expect(result.pages[0].html).toContain('<figure class="quote" data-source="src1"');
    expect(result.pages[0].html).toContain("An equivalence relation is reflexive, symmetric and transitive.");
    expect(result.pages[0].html).not.toContain("Not in the file");
    expect(await f.leftovers()).toEqual([]);
  }));

  it("accepts a live model switch while quota and manual pause are both active, even without original fallbacks", () => withBridgeFixture(async (f) => {
    const root = await f.tempDir("padsync-live-route-");
    await mkdir(join(root, "CS1231S"));
    const text = "An equivalence relation is reflexive, symmetric and transitive.";
    await writeFile(join(root, "CS1231S", "notes.md"), text);
    await f.startBridge({ sources: { root } });
    const request = {
      version: 1, course: "CS1231S", step: "process", pictures: true, commentary: false, weeks: [],
      concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }],
      sources: [{ id: "n", name: "notes.md", path: "notes.md", fingerprint: createHash("sha256").update(text).digest("hex"),
        class: "readable", state: "new", modifiedAt: 1 }],
    };
    const response = await f.api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course",
      agent: "claude", options: { model: "exhausted" }, question: "Process",
      files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
    const id = response.body.job.id;
    const path = "/api/jobs/" + id + "/workspace";
    const status = async () => {
      const row = (await f.api.call("GET", path)).body.rows.find((r: { key: string }) => r.key === "recovery");
      return row && JSON.parse(row.data);
    };
    const waiting = await f.waitFor(status, s => !!s?.reason);
    expect(waiting.until).toBeGreaterThan(Date.now() + 60_000);
    expect(waiting.primary).toBe("exhausted · claude");
    const routing = { primary: "claude:claude:sonnet", effort: "low", mechanical: "primary", fallbacks: [] };
    expect((await f.api.call("POST", path, { paused: true, routing })).status).toBe(200);
    // PADSYNC_BRIDGE_RETRY_MS=50: wait for several full control/quota poll cycles while paused.
    await f.waitFor(async () => f.logs(), (l) => l.includes("paused by user"));
    await new Promise(r => setTimeout(r, 200));
    expect((await f.job(id)).status).toBe("running");
    expect((await f.api.call("POST", path, { paused: false })).status).toBe(200);
    const done = await f.waitFor(() => f.job(id), j => j.status === "done" || j.status === "error");
    expect(done.status).toBe("done");
    const result = JSON.parse((await f.api.call("GET", "/api/jobs/" + id)).body.job.resultFiles[0].text);
    expect(result.processed).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
    expect(result.tokenUsage).toMatchObject({ calls: 2, reported: 1 });
    expect(await status()).toMatchObject({ applied: routing, primary: "sonnet · claude" });
  }), 30_000);

  it("resumes a quota wait, then replays a finished course across a lost request and a lost receipt", () => withBridgeFixture(async f => {
    const root = await f.tempDir("padsync-reclaim-");
    await mkdir(join(root, "CS1231S"));
    const text = "An equivalence relation is reflexive, symmetric and transitive.";
    await writeFile(join(root, "CS1231S", "notes.md"), text);
    const finals: { claimId: string; files: { text: string }[] }[] = [];
    f.interceptFinish = update => {
      finals.push(update);
      return finals.length === 1 ? "hold" : finals.length === 2 ? "truncate" : undefined;
    };
    await f.startBridge({ sources: { root }, usageProbeMins: 0 });
    const request = {
      version: 1, course: "CS1231S", step: "process", pictures: true, commentary: false, weeks: [],
      concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }],
      sources: [{ id: "n", name: "notes.md", path: "notes.md", fingerprint: createHash("sha256").update(text).digest("hex"),
        class: "readable", state: "new", modifiedAt: 1 }],
    };
    const { body } = await f.api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course",
      agent: "claude", options: { model: "exhausted" }, question: "Process",
      files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
    const id = body.job.id;
    const path = "/api/jobs/" + id + "/workspace";
    const restart = async (signal: "SIGTERM" | "SIGKILL") => {
      const child = f.bridge()!;
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      child.kill(signal);
      await exited;
      expect((await f.job(id)).status).toBe("running");
      f.api.sql("update jobs set updated_at=updated_at-610000 where id=?", id);
      f.respawnBridge();
    };
    await f.waitFor(async () => f.logs(), logs => logs.includes("Usage paused · retrying"));
    await f.waitFor(async () => (await f.api.call("GET", "/api/jobs/" + id + "/steps")).body.steps[0]?.status, s => s === "error");
    await restart("SIGTERM");
    await f.waitFor(async () => f.logs(), logs => (logs.match(/Usage paused · retrying/g) ?? []).length === 2);
    expect((await f.api.call("POST", path, { routing: { primary: "claude:claude:sonnet" } })).status).toBe(200);
    await f.waitFor(async () => finals.length, n => n === 1);
    const result = JSON.parse(finals[0].files[0].text);
    expect(result.tokenUsage).toMatchObject({ calls: 2, reported: 1 });
    expect(result.pages[0].html).toContain(text);
    // Recomputing from the source is now impossible.
    await rm(join(root, "CS1231S"), { recursive: true });
    await restart("SIGKILL");
    await f.waitFor(async () => f.logs(), logs => logs.includes(`job ${id} done`));
    expect(finals).toHaveLength(3);
    expect(finals[1].claimId).not.toBe(finals[0].claimId);
    expect(finals[2].claimId).toBe(finals[1].claimId);
    expect(finals.map(f => f.files)).toEqual(Array(3).fill(finals[0].files));
    expect((await f.job(id)).resultFiles[0].text).toBe(finals[0].files[0].text);
    const { steps } = (await f.api.call("GET", "/api/jobs/" + id + "/steps")).body;
    expect(steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "a1", model: "exhausted", status: "error" }),
      expect.objectContaining({ id: "a2", model: "sonnet", status: "done" }),
    ]));
    expect(steps).toHaveLength(2);
    expect(await readdir(join(f.jobTmp(), "..", "pipeline-checkpoints"))).toEqual([]);
  }), 30_000);

  it("stops between extractions at the reported token limit and resumes when it is cleared", () => withBridgeFixture(async (f) => {
    const root = await f.tempDir("padsync-budget-");
    await mkdir(join(root, "CS1231S"));
    const sources = [];
    for (const id of ["first", "second"]) {
      const text = "An equivalence relation is reflexive, symmetric and transitive. " + id;
      const path = id + ".md";
      await writeFile(join(root, "CS1231S", path), text);
      sources.push({ id, name: path, path, fingerprint: createHash("sha256").update(text).digest("hex"),
        class: "readable", state: "new", modifiedAt: 1 });
    }
    await f.startBridge({ sources: { root } });
    const request = {
      version: 1, course: "CS1231S", step: "process", pictures: true, commentary: false, fallbacks: [], sources,
      policy: { maxTokens: 20 }, weeks: [],
      concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }],
    };
    const response = await f.api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course", agent: "claude",
      question: "Process", files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
    const id = response.body.job.id;
    await f.waitFor(async () => f.logs(), (text) => text.includes("token limit reached"));
    const path = "/api/jobs/" + id + "/workspace";
    const usage = await f.waitFor(async () => {
      const workspace = await f.api.call("GET", path);
      return workspace.body.rows.find((r: { key: string }) => r.key === "usage");
    }, (row) => !!row);
    expect(JSON.parse(usage.data)).toMatchObject({ calls: 1, input: 18, output: 2, maxTokens: 20 });
    expect((await f.job(id)).status).toBe("running");
    expect((await f.api.call("POST", path, { maxTokens: 0 })).status).toBe(200);
    const done = await f.waitFor(() => f.job(id), (j) => j.status === "done" || j.status === "error");
    expect(done.status).toBe("done");
    const result = JSON.parse((await f.api.call("GET", "/api/jobs/" + id)).body.job.resultFiles[0].text);
    expect(result.tokenUsage).toMatchObject({ calls: 2, reported: 2, input: 36, output: 4 });
    expect(result.processed).toHaveLength(2);
  }), 25_000);

  it("stops the agent when the user cancels", () => withBridgeFixture(async (f) => {
    await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.status === "running" && j.output.length > 0);
    await f.cancel(id);
    await f.waitFor(async () => f.logs(), (l) => l.includes("cancelled by user"));
    expect((await f.job(id)).status).toBe("cancelled");
    await f.waitFor(f.leftovers, (l) => l.length === 0, 8000);
  }));

  it("on SIGTERM stops the agent, removes its job folder, reports the job and exits", () => withBridgeFixture(async (f) => {
    await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.status === "running" && j.output.length > 0);
    expect(await f.leftovers()).toHaveLength(1);
    const exited = new Promise<number | null>((r) => f.bridge()!.on("exit", r));
    f.bridge()!.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(await f.leftovers()).toEqual([]);
    const j = await f.job(id);
    expect(j.status).toBe("error");
    expect(j.error).toMatch(/bridge was stopped/);
  }));

  it("removes job folders an earlier, killed bridge left behind", () => withBridgeFixture(async (f) => {
    await f.startBridge();
    await f.waitFor(async () => f.logs(), (l) => l.includes("polling"));
    f.bridge()!.kill("SIGKILL");
    const stale = join(f.jobTmp(), "padsync-job-stale");
    await mkdir(stale);
    await writeFile(join(stale, "context.md"), "old solution");
    const old = new Date(Date.now() - 2 * 3600_000);
    await utimes(stale, old, old);
    const fresh = join(f.jobTmp(), "padsync-job-fresh");
    await mkdir(fresh);
    f.respawnBridge();
    await f.waitFor(async () => f.logs(), (l) => l.includes("removed 1 job folder"));
    expect((await f.leftovers()).sort()).toEqual(["padsync-job-fresh"]);
  }));

  it("stops a running agent and exits 2 after revocation", () => withBridgeFixture(async (f) => {
    const token = await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.output.length > 0);
    const exited = new Promise<number | null>((r) => f.bridge()!.on("exit", r));
    f.revokeAll();
    expect(await exited).toBe(2);
    expect(f.logs()).not.toContain(token);
  }));

  it("abandons a job after ownership is lost (409)", () => withBridgeFixture(async (f) => {
    await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.output.length > 0);
    f.api.sql("update jobs set claimed_by = 'other' where id = ?", id);
    const next = await f.ask("next question");
    await f.waitFor(() => f.job(next), (j) => j.status === "done", 20000);
    expect((await f.job(id)).output).toBe("Checking line 3");
  }));

  it("backs off on network failures and recovers without leaking its token", () => withBridgeFixture(async (f) => {
    f.setDisconnect(true);
    const token = await f.startBridge();
    await f.waitFor(async () => f.logs(), (l) => (l.match(/retrying in /g) ?? []).length >= 2);
    expect(f.bridge()!.exitCode).toBeNull();
    f.setDisconnect(false);
    const id = await f.ask("recover");
    await f.waitFor(() => f.job(id), (j) => j.status === "done");
    expect(f.logs()).not.toContain(token);
  }));

  it("exits with code 2 when its token is revoked", () => withBridgeFixture(async (f) => {
    await f.startBridge();
    await f.waitFor(async () => f.logs(), (l) => l.includes("polling"));
    f.revokeAll();
    const code = await new Promise<number | null>((r) => f.bridge()!.on("exit", r));
    expect(code).toBe(2);
    expect(f.logs()).toContain("device token was rejected");
  }));

  describe("context bundles", () => {
    const files = () => {
      const sections = [{ id: "s1", data: { order: 1, title: "Q1", blocks: [{ type: "markdown", text: "Evaluate $x$" }], template: "plain", minHeight: 500, createdAt: 0 } }];
      const b = buildBundle({ title: "NB", sections: sections.map((s) => ({ ...s, notes: [], lastActivity: 0, render: { base64: PNG_DATA_URL.split(",")[1], width: 1, height: 1 } })) as never }, DEFAULT_CONTEXT);
      return { b, sections };
    };

    it("writes the bundle to the temp dir, returns the agent's out/ copies, and removes the dir", () => withBridgeFixture(async (f) => {
      await f.startBridge();
      const { b, sections } = files();
      const id = await f.askBundle("Rename Q1", b.files);
      const done = await f.waitFor(() => f.job(id), (j) => j.status === "done");
      expect(done.output).toContain("tools=Read,Glob,Grep,Write,Edit listed=true mode=acceptEdits inline=true images=1");
      expect(done.output).toContain("link.md (not a regular file)");
      expect(done.resultFiles.map((x) => x.path).sort()).toEqual(["notebook.json", "notes.md"]);
      const nb = done.resultFiles.find((x) => x.path === "notebook.json")!;
      const parsed = parseReturnedNotebook(nb.text!, sections as never);
      expect(parsed.problems).toEqual([]);
      expect(parsed.changes.map((c) => c.kind)).toEqual(["update", "add"]);
      expect(parsed.changes[0]).toMatchObject({ kind: "update", id: "s1", fields: ["title"], patch: { title: "Edited by AI" } });
      expect(await f.leftovers()).toEqual([]);
    }));

    it("returns no files and removes the dir when the agent fails", () => withBridgeFixture(async (f) => {
      await f.startBridge();
      const id = await f.askBundle("FAIL now", files().b.files);
      const done = await f.waitFor(() => f.job(id), (j) => j.status === "error");
      expect(done.error).toMatch(/exited with code 3/);
      expect(done.resultFiles).toEqual([]);
      await f.waitFor(f.leftovers, (l) => l.length === 0);
    }));

    it("removes the dir when a bundle job is cancelled", () => withBridgeFixture(async (f) => {
      await f.startBridge();
      const id = await f.askBundle("HANG please", files().b.files);
      await f.waitFor(() => f.job(id), (j) => j.status === "running");
      await f.waitFor(f.leftovers, (l) => l.length === 1);
      await f.cancel(id);
      await f.waitFor(async () => f.logs(), (l) => l.includes("cancelled by user"));
      await f.waitFor(f.leftovers, (l) => l.length === 0);
      expect((await f.job(id)).resultFiles).toEqual([]);
    }));
  });
});
