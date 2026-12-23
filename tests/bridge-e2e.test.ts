import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
await new Promise((r) => setTimeout(r, 450)); // long enough to observe a progress flush
out({ type: "result", subtype: "success", is_error: false, result: "image=" + sawImage + " context=" + sawContext + " paths=" + byPath + " q=" + /My question:\\n(.*)/.exec(prompt)[1] });
`;

let server: Server;
let base: string;
let bridge: ChildProcess | null = null;
let logs = "";
let api: WorkerApi;
let disconnect = false;
let jobTmp = "";
const bridgeHomes: string[] = [];
let lastEnv: NodeJS.ProcessEnv = process.env;
const leftovers = async () => (await readdir(jobTmp)).filter((n) => n.startsWith("padsync-job-"));

async function startBridge(extra: Record<string, unknown> = {}) {
  const { token } = await api.token("e2e");
  const dir = await mkdtemp(join(tmpdir(), "padsync-e2e-"));
  bridgeHomes.push(dir);
  const fakeClaude = join(dir, "fake-claude.mjs");
  await writeFile(fakeClaude, FAKE_CLAUDE);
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
    PADSYNC_BRIDGE_POLL_MS: "150",
    PADSYNC_BRIDGE_FOLLOW_UP_POLL_MS: "100",
    PADSYNC_BRIDGE_FLUSH_MS: "40",
    PADSYNC_BRIDGE_HEARTBEAT_MS: "150",
  };
  bridge = spawn(process.execPath, [join(__dirname, "..", "bridge", "padsync-bridge.ts"), "run"], {
    env: lastEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  bridge.stdout!.on("data", (d) => (logs += d));
  bridge.stderr!.on("data", (d) => (logs += d));
  return token;
}

async function ask(question: string) {
  return (await api.call("POST", "/api/jobs", { notebookId: "nb", sectionId: "s", agent: "claude", question, context: "Evaluate $x$", image: PNG_DATA_URL })).body.job.id as string;
}

async function askBundle(question: string, files: unknown[]) {
  const res = await api.call("POST", "/api/jobs", { notebookId: "nb", sectionId: "s", agent: "claude", question, files, options: { allowEdits: true } });
  expect(res.status).toBe(201);
  return res.body.job.id as string;
}

async function job(id: string) {
  return (await api.call("GET", `/api/jobs/${id}`)).body.job as { status: string; output: string; error: string | null; resultFiles: { path: string; text?: string }[] };
}

const cancel = (id: string) => api.call("POST", `/api/jobs/${id}/cancel`);
const revokeAll = () => api.sql("update device_tokens set revoked_at = ?", Date.now());

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last=${JSON.stringify(v)}\nbridge logs:\n${logs}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeEach(async () => {
  api = await workerApi();
  logs = "";
  disconnect = false;
  server = createServer(async (inReq, out) => {
    if (disconnect) { inReq.socket.destroy(); return; }
    const chunks: Buffer[] = [];
    for await (const c of inReq) chunks.push(c as Buffer);
    const res = await api.fetch(new URL(inReq.url!, base).href, {
      method: inReq.method,
      headers: inReq.headers as Record<string, string>,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    out.writeHead(res.status, Object.fromEntries(res.headers)).end(Buffer.from(await res.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  bridge?.kill("SIGKILL");
  bridge = null;
  await new Promise((r) => server.close(r));
  for (const home of bridgeHomes.splice(0)) await rm(home, { recursive: true, force: true });
});

describe("bridge end to end", () => {
  it("routes a cited chat, runs the library tool, verifies and hands off a study pack", async () => {
    await startBridge();
    await api.call("PUT", "/api/prefs", { key: "ai.subagents", value: { library: true, verify: true, autoRoute: true } });
    const { thread } = (await api.call("POST", "/api/chat/threads", { notebookId: "nb", agent: "claude" })).body;
    const url = "/api/chat/threads/" + thread.id;
    const send = (question: string) => api.call("POST", url + "/turns", { question, files: [], uploads: [], options: { webSearch: true } });
    const turns = async () => (await api.call("GET", url)).body.turns as { status: string; output: string }[];
    await send("Prove the study fixture");
    const [first] = await waitFor(turns, rows => rows[0]?.status === "done");
    expect(first.output).toContain("Routed to");
    expect(first.output).toContain("search_library true true");
    expect(first.output).toContain("Reviewer checked the draft");
    await send("/study study fixture");
    const rows = await waitFor(turns, rows => rows[2]?.status === "done");
    expect(rows[1].output).toContain("Study task started");
    expect(rows[2].output).toBe("Practice questions ready");
    await send("/research study fixture");
    const research = await waitFor(turns, turns => turns[3]?.status === "done");
    expect(research[3].output).toContain("No source links were returned");
  }, 25000);

  it("claims a job, runs the agent with the section files, streams, and completes", async () => {
    await startBridge();
    const id = await ask("Is line 3 right?");
    const streaming = await waitFor(() => job(id), (j) => j.status === "running" && j.output.includes("Checking line 3"));
    expect(streaming.output).toBe("Checking line 3");
    const done = await waitFor(() => job(id), (j) => j.status === "done");
    expect(done.output).toBe("image=true context=true paths=true q=Is line 3 right?");
    expect(await leftovers()).toEqual([]);
    expect(logs).not.toMatch(/psd_[A-Za-z0-9_-]{20,}/); // never logs the full token
  });

  it("runs Update sources: scans the course folder and returns the list, with no agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "padsync-courses-"));
    await mkdir(join(root, "CS1231S", "Week 5"), { recursive: true });
    await writeFile(join(root, "CS1231S", "Week 5", "L09 notes.pdf"), "notes");
    await writeFile(join(root, "CS1231S", "Syllabus.pdf"), "syllabus");
    await startBridge({ sources: { root } });
    const res = await api.call("POST", "/api/jobs", { kind: "sources", notebookId: "course", agent: "claude", question: JSON.stringify({ course: "CS1231S" }) });
    expect(res.status).toBe(201);
    const done = await waitFor(() => job(res.body.job.id), (j) => j.status === "done");
    const scan = JSON.parse(done.output);
    expect(scan).toMatchObject({ version: 1, course: "CS1231S", found: true });
    expect(scan.files.map((f: { path: string; class: string }) => [f.path, f.class])).toEqual([["Syllabus.pdf", "admin"], ["Week 5/L09 notes.pdf", "readable"]]);
    expect(await leftovers()).toEqual([]);
  });

  it.each([false, true])("returns checked pages through the real bridge (ordered quota fallback: %s)", async (limited) => {
    const root = await mkdtemp(join(tmpdir(), "padsync-courses-"));
    const text = "Week 5 notes\nAn equivalence relation is reflexive, symmetric and transitive.\n";
    await mkdir(join(root, "CS1231S", "Week 5"), { recursive: true });
    await writeFile(join(root, "CS1231S", "Week 5", "notes.md"), text);
    await startBridge({ sources: { root } });
    const request = {
      version: 1, course: "CS1231S", step: "process", pictures: true,
      ...(limited ? { fallbacks: ["opus", "sonnet"].map(model => ({ agent: "claude", options: { model } })) } : {}),
      concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }], weeks: [],
      sources: [{ id: "src1", path: "Week 5/notes.md", name: "notes.md", fingerprint: createHash("sha256").update(text).digest("hex"), class: "readable", state: "new", modifiedAt: 1 }],
    };
    const res = await api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course", agent: "claude", options: limited ? { model: "exhausted" } : {}, question: "Process", files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
    expect(res.status).toBe(201);
    const done = await waitFor(() => job(res.body.job.id), (j) => j.status === "done" || j.status === "error");
    expect(done.status).toBe("done");
    expect(done.output).toContain("Processed 1: notes.md (1 piece)");
    if (limited) expect(logs.replace(/\s+/g, " ")).toMatch(/Usage limit · exhausted.*Usage resumed · using opus.*Usage limit · opus.*Usage resumed · using sonnet/);
    const full = (await api.call("GET", `/api/jobs/${res.body.job.id}`)).body.job;
    const result = JSON.parse(full.resultFiles[0].text);
    if (limited) expect(result.tokenUsage.fallbackModels).toEqual(["opus · claude", "sonnet · claude"]);
    expect(result.processed).toEqual([{ id: "src1", fingerprint: request.sources[0].fingerprint, units: 1, dropped: 1, events: 0 }]);
    expect(result.pages[0].html).toContain('<figure class="quote" data-source="src1"');
    expect(result.pages[0].html).toContain("An equivalence relation is reflexive, symmetric and transitive.");
    expect(result.pages[0].html).not.toContain("Not in the file");
    expect(await leftovers()).toEqual([]);
  });

  it("accepts a live model switch while quota and manual pause are both active, even without original fallbacks", async () => {
    const root = await mkdtemp(join(tmpdir(), "padsync-live-route-"));
    try {
      await mkdir(join(root, "CS1231S"));
      const text = "An equivalence relation is reflexive, symmetric and transitive.";
      await writeFile(join(root, "CS1231S", "notes.md"), text);
      await startBridge({ sources: { root } });
      const request = {
        version: 1, course: "CS1231S", step: "process", pictures: true, commentary: false, weeks: [],
        concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }],
        sources: [{ id: "n", name: "notes.md", path: "notes.md", fingerprint: createHash("sha256").update(text).digest("hex"),
          class: "readable", state: "new", modifiedAt: 1 }],
      };
      const response = await api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course",
        agent: "claude", options: { model: "exhausted" }, question: "Process",
        files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
      const id = response.body.job.id;
      const path = "/api/jobs/" + id + "/workspace";
      const status = async () => {
        const row = (await api.call("GET", path)).body.rows.find((r: { key: string }) => r.key === "recovery");
        return row && JSON.parse(row.data);
      };
      const waiting = await waitFor(status, s => !!s?.reason);
      expect(waiting.until).toBeGreaterThan(Date.now() + 60_000);
      expect(waiting.primary).toBe("exhausted · claude");
      const routing = { primary: "claude:claude:sonnet", effort: "low", mechanical: "primary", fallbacks: [] };
      expect((await api.call("POST", path, { paused: true, routing })).status).toBe(200);
      await new Promise(r => setTimeout(r, 3300));
      expect((await job(id)).status).toBe("running");
      expect((await api.call("POST", path, { paused: false })).status).toBe(200);
      const done = await waitFor(() => job(id), j => j.status === "done" || j.status === "error");
      expect(done.status).toBe("done");
      const result = JSON.parse((await api.call("GET", "/api/jobs/" + id)).body.job.resultFiles[0].text);
      expect(result.processed).toHaveLength(1);
      expect(result.failed).toHaveLength(0);
      expect(result.tokenUsage).toMatchObject({ calls: 2, reported: 1 });
      expect(await status()).toMatchObject({ applied: routing, primary: "sonnet · claude" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("stops between extractions at the reported token limit and resumes when it is cleared", async () => {
    const root = await mkdtemp(join(tmpdir(), "padsync-budget-"));
    try {
      await mkdir(join(root, "CS1231S"));
      const sources = [];
      for (const id of ["first", "second"]) {
        const text = "An equivalence relation is reflexive, symmetric and transitive. " + id;
        const path = id + ".md";
        await writeFile(join(root, "CS1231S", path), text);
        sources.push({ id, name: path, path, fingerprint: createHash("sha256").update(text).digest("hex"),
          class: "readable", state: "new", modifiedAt: 1 });
      }
      await startBridge({ sources: { root } });
      const request = {
        version: 1, course: "CS1231S", step: "process", pictures: true, commentary: false, fallbacks: [], sources,
        policy: { maxTokens: 20 }, weeks: [],
        concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }],
      };
      const response = await api.call("POST", "/api/jobs", { kind: "pipeline", notebookId: "course", agent: "claude",
        question: "Process", files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(request) }] });
      const id = response.body.job.id;
      await waitFor(async () => logs, (text) => text.includes("token limit reached"));
      const path = "/api/jobs/" + id + "/workspace";
      const workspace = await api.call("GET", path);
      const usage = workspace.body.rows.find((r: { key: string }) => r.key === "usage");
      expect(JSON.parse(usage.data)).toMatchObject({ calls: 1, input: 18, output: 2, maxTokens: 20 });
      expect((await job(id)).status).toBe("running");
      expect((await api.call("POST", path, { maxTokens: 0 })).status).toBe(200);
      const done = await waitFor(() => job(id), (j) => j.status === "done" || j.status === "error");
      expect(done.status).toBe("done");
      const result = JSON.parse((await api.call("GET", "/api/jobs/" + id)).body.job.resultFiles[0].text);
      expect(result.tokenUsage).toMatchObject({ calls: 2, reported: 2, input: 36, output: 4 });
      expect(result.processed).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 25_000);

  it("stops the agent when the user cancels", async () => {
    await startBridge();
    const id = await ask("HANG please");
    await waitFor(() => job(id), (j) => j.status === "running" && j.output.length > 0);
    await cancel(id);
    await waitFor(async () => logs, (l) => l.includes("cancelled by user"));
    expect((await job(id)).status).toBe("cancelled");
    await waitFor(leftovers, (l) => l.length === 0, 8000);
  });

  it("on SIGTERM stops the agent, removes its job folder, reports the job and exits", async () => {
    await startBridge();
    const id = await ask("HANG please");
    await waitFor(() => job(id), (j) => j.status === "running" && j.output.length > 0);
    expect(await leftovers()).toHaveLength(1);
    const exited = new Promise<number | null>((r) => bridge!.on("exit", r));
    bridge!.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(await leftovers()).toEqual([]);
    const j = await job(id);
    expect(j.status).toBe("error");
    expect(j.error).toMatch(/bridge was stopped/);
  });

  it("removes job folders an earlier, killed bridge left behind", async () => {
    await startBridge();
    await waitFor(async () => logs, (l) => l.includes("polling"));
    bridge!.kill("SIGKILL");
    const stale = join(jobTmp, "padsync-job-stale");
    await mkdir(stale);
    await writeFile(join(stale, "context.md"), "old solution");
    const old = new Date(Date.now() - 2 * 3600_000);
    await utimes(stale, old, old);
    const fresh = join(jobTmp, "padsync-job-fresh");
    await mkdir(fresh);
    bridge = spawn(process.execPath, [join(__dirname, "..", "bridge", "padsync-bridge.ts"), "run"], { env: lastEnv, stdio: ["ignore", "pipe", "pipe"] });
    bridge.stdout!.on("data", (d) => (logs += d));
    await waitFor(async () => logs, (l) => l.includes("removed 1 job folder"));
    expect((await leftovers()).sort()).toEqual(["padsync-job-fresh"]);
  });

  it("stops a running agent and exits 2 after revocation", async () => {
    const token = await startBridge();
    const id = await ask("HANG please");
    await waitFor(() => job(id), (j) => j.output.length > 0);
    const exited = new Promise<number | null>((r) => bridge!.on("exit", r));
    revokeAll();
    expect(await exited).toBe(2);
    expect(logs).not.toContain(token);
  });

  it("abandons a job after ownership is lost (409)", async () => {
    await startBridge();
    const id = await ask("HANG please");
    await waitFor(() => job(id), (j) => j.output.length > 0);
    api.sql("update jobs set claimed_by = 'other' where id = ?", id);
    const next = await ask("next question");
    await waitFor(() => job(next), (j) => j.status === "done", 20000);
    expect((await job(id)).output).toBe("Checking line 3");
  });

  it("backs off on network failures and recovers without leaking its token", async () => {
    disconnect = true;
    const token = await startBridge();
    await waitFor(async () => logs, (l) => (l.match(/retrying in /g) ?? []).length >= 2);
    expect(bridge!.exitCode).toBeNull();
    disconnect = false;
    const id = await ask("recover");
    await waitFor(() => job(id), (j) => j.status === "done");
    expect(logs).not.toContain(token);
  });

  it("exits with code 2 when its token is revoked", async () => {
    await startBridge();
    await waitFor(async () => logs, (l) => l.includes("polling"));
    revokeAll();
    const code = await new Promise<number | null>((r) => bridge!.on("exit", r));
    expect(code).toBe(2);
    expect(logs).toContain("device token was rejected");
  });
  describe("context bundles", () => {
    const files = () => {
      const sections = [{ id: "s1", data: { order: 1, title: "Q1", blocks: [{ type: "markdown", text: "Evaluate $x$" }], template: "plain", minHeight: 500, createdAt: 0 } }];
      const b = buildBundle({ title: "NB", sections: sections.map((s) => ({ ...s, notes: [], lastActivity: 0, render: { base64: PNG_DATA_URL.split(",")[1], width: 1, height: 1 } })) as never }, DEFAULT_CONTEXT);
      return { b, sections };
    };

    it("writes the bundle to the temp dir, returns the agent's out/ copies, and removes the dir", async () => {
      await startBridge();
      const { b, sections } = files();
      const id = await askBundle("Rename Q1", b.files);
      const done = await waitFor(() => job(id), (j) => j.status === "done");
      expect(done.output).toContain("tools=Read,Glob,Grep,Write,Edit listed=true mode=acceptEdits inline=true images=1");
      expect(done.output).toContain("link.md (not a regular file)");
      expect(done.resultFiles.map((f) => f.path).sort()).toEqual(["notebook.json", "notes.md"]);
      const nb = done.resultFiles.find((f) => f.path === "notebook.json")!;
      const parsed = parseReturnedNotebook(nb.text!, sections as never);
      expect(parsed.problems).toEqual([]);
      expect(parsed.changes.map((c) => c.kind)).toEqual(["update", "add"]);
      expect(parsed.changes[0]).toMatchObject({ kind: "update", id: "s1", fields: ["title"], patch: { title: "Edited by AI" } });
      expect(await leftovers()).toEqual([]);
    });

    it("returns no files and removes the dir when the agent fails", async () => {
      await startBridge();
      const id = await askBundle("FAIL now", files().b.files);
      const done = await waitFor(() => job(id), (j) => j.status === "error");
      expect(done.error).toMatch(/exited with code 3/);
      expect(done.resultFiles).toEqual([]);
      await waitFor(leftovers, (l) => l.length === 0);
    });

    it("removes the dir when a bundle job is cancelled", async () => {
      await startBridge();
      const id = await askBundle("HANG please", files().b.files);
      await waitFor(() => job(id), (j) => j.status === "running");
      await waitFor(leftovers, (l) => l.length === 1);
      await cancel(id);
      await waitFor(async () => logs, (l) => l.includes("cancelled by user"));
      await waitFor(leftovers, (l) => l.length === 0);
      expect((await job(id)).resultFiles).toEqual([]);
    });
  });
});
