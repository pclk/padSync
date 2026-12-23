import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { offeredTicket, tokenLogin } from "../worker/src/auth";
import { testRoom, type TestRoom } from "./helpers/room";
import { PNG_DATA_URL, bridgeToken, call, type Json } from "./helpers/room-api";

// The real bridge CLI, as a separate process, talking HTTP to the Worker's routes (testRoom) and
// running a fake `claude`. The test server also plays the room's /bridge socket, so a queued job
// reaches the bridge as {t: "jobs"} (tests/bridge-e2e.test.ts does the same against the Next routes).

const FAKE_CLAUDE = `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("9.9.9 (Fake Claude)"); process.exit(0); }
const fs = await import("node:fs");
// Each run noted with its pid, for the tests that count runs and look for leftover processes.
if (__AGENT_LOG__) fs.appendFileSync(__AGENT_LOG__, process.pid + "\\n");
let prompt = "";
for await (const c of process.stdin) prompt += c;
if (process.argv.includes("--input-format")) prompt = JSON.parse(prompt).message.content.filter((c) => c.type === "text").map((c) => c.text).join("");
const sawImage = fs.existsSync("section.png") && fs.readFileSync("section.png").subarray(1, 4).toString() === "PNG";
const sawContext = fs.existsSync("context.md") && fs.readFileSync("context.md", "utf8").includes("Evaluate");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init" });
out({ type: "assistant", message: { content: [{ type: "text", text: "Checking line 3" }] } });
if (prompt.includes("HANG")) await new Promise((r) => setTimeout(r, 60000));
const holdFile = __HOLD_STREAM__;
if (holdFile) {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(holdFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}
out({ type: "result", subtype: "success", is_error: false, result: "image=" + sawImage + " context=" + sawContext });
`;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** One unmasked text frame, server to client (RFC 6455); our frames are short. */
const frame = (text: string) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);

interface WorkerBridgeFixture {
  t: TestRoom;
  logs: () => string;
  bridge: () => ChildProcess | null;
  finals: Json[];
  setLoseFinals: (list: ("before" | "after")[]) => void;
  agentRuns: () => Promise<number[]>;
  startBridge: (extra?: (dir: string) => Promise<Json>, opts?: { holdStream?: boolean }) => Promise<string>;
  releaseStream: () => Promise<void>;
  ask: (question: string) => Promise<string>;
  job: (id: string) => Promise<Json>;
  leftovers: () => Promise<string[]>;
  waitFor: <T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms?: number) => Promise<T>;
}

async function withWorkerBridgeFixture<R>(run: (f: WorkerBridgeFixture) => Promise<R>): Promise<R> {
  const t = testRoom();
  let logs = "";
  const state: { bridge: ChildProcess | null } = { bridge: null };
  let jobTmp = "";
  let sockets: Duplex[] = [];
  const finals: Json[] = [];
  let loseFinals: ("before" | "after")[] = [];
  let agentLog = "";
  let holdFile = "";
  const dirs: string[] = [];

  // The room's sockets: frames for the bridge go to every socket the test server accepted.
  t.room.sendBridges = (f) => {
    t.sent.bridges.push(f);
    for (const s of sockets) s.write(frame(JSON.stringify(f)));
    return sockets.length;
  };
  const server = createServer(async (inReq, out) => {
    const chunks: Buffer[] = [];
    for await (const c of inReq) chunks.push(c as Buffer);
    let lose: "before" | "after" | undefined;
    if (inReq.method === "POST" && /^\/api\/bridge\/jobs\/[^/]+$/.test(inReq.url!) && chunks.length) {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.status) {
        finals.push(body);
        lose = loseFinals.shift();
      }
    }
    // Lost before the Worker saw it: a 503 from in front of it.
    if (lose === "before") return out.writeHead(503, { "content-type": "application/json" }).end("{}");
    const res = await t.fetch(new URL(inReq.url!, base).href, {
      method: inReq.method,
      headers: inReq.headers as Record<string, string>,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    // Saved, but the answer never got back.
    if (lose === "after") return out.writeHead(502, { "content-type": "application/json" }).end("{}");
    out.writeHead(res.status, Object.fromEntries(res.headers)).end(Buffer.from(await res.arrayBuffer()));
  });
  // /bridge, as worker/src/index.ts accepts it: a bridge ticket offered as a subprotocol.
  server.on("upgrade", async (req, socket) => {
    const ticket = offeredTicket(req.headers["sec-websocket-protocol"] ?? null);
    if (req.url !== "/bridge" || !(await tokenLogin(ticket, "bridge", t.env.SYNC_SECRET, "pclk"))) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: padsync.v1\r\n\r\n`);
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("close", () => (sockets = sockets.filter((s) => s !== socket)));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const fixture: WorkerBridgeFixture = {
    t,
    logs: () => logs,
    bridge: () => state.bridge,
    finals,
    setLoseFinals: (list) => { loseFinals = list; },
    agentRuns: async () => (await readFile(agentLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number),
    startBridge: async (extra = async () => ({}), opts = {}) => {
      const { token } = await bridgeToken(t, "e2e");
      const dir = await mkdtemp(join(tmpdir(), "padsync-worker-e2e-"));
      dirs.push(dir);
      const fakeClaude = join(dir, "fake-claude.mjs");
      agentLog = join(dir, "agent-runs.log");
      holdFile = opts.holdStream ? join(dir, "release-stream") : "";
      // The bridge runs the agent with a filtered environment: the log's path goes in the script.
      await writeFile(
        fakeClaude,
        FAKE_CLAUDE
          .replace(/__AGENT_LOG__/g, JSON.stringify(agentLog))
          .replace("__HOLD_STREAM__", JSON.stringify(holdFile)),
      );
      await chmod(fakeClaude, 0o755);
      jobTmp = join(await realpath(dir), "tmp");
      await mkdir(jobTmp);
      const cfg = join(dir, "bridge.json");
      // With speech on, the bridge would install its Python packages (up to 1 GB) into this folder and outlive the test.
      await writeFile(cfg, JSON.stringify({ server: base, token, agents: ["claude"], claudeBin: fakeClaude, speech: false, ...(await extra(dir)) }), { mode: 0o600 });
      state.bridge = spawn(process.execPath, [join(__dirname, "..", "bridge", "padsync-bridge.ts"), "run"], {
        env: {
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
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      state.bridge.stdout!.on("data", (d) => (logs += d));
      state.bridge.stderr!.on("data", (d) => (logs += d));
      return token;
    },
    releaseStream: async () => { if (holdFile) await writeFile(holdFile, ""); },
    ask: async (question) =>
      (await call(t, "POST", "/api/jobs", { notebookId: "nb", sectionId: "s", agent: "claude", question, context: "Evaluate $x$", image: PNG_DATA_URL })).body.job.id as string,
    job: async (id) => (await call(t, "GET", `/api/jobs/${id}`)).body.job as Json,
    leftovers: async () => (await readdir(jobTmp)).filter((n) => n.startsWith("padsync-job-")),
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
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    for (const d of dirs) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

describe.concurrent("bridge end to end, against the Worker", () => {
  it("opens the room's socket, is woken by a queued job, runs it with the section files, streams and completes", () => withWorkerBridgeFixture(async (f) => {
    await f.startBridge(undefined, { holdStream: true });
    await f.waitFor(async () => f.logs(), (l) => l.includes("realtime: live"));
    const id = await f.ask("Is line 3 right?");
    expect(f.t.sent.bridges).toContainEqual({ t: "jobs" });
    // Live, the bridge polls every 30 minutes: only the wake gets this job started.
    const streaming = await f.waitFor(() => f.job(id), (j) => j.status === "running" && j.output.includes("Checking line 3"), 5000);
    expect(streaming.output).toBe("Checking line 3");
    await f.releaseStream();
    const done = await f.waitFor(() => f.job(id), (j) => j.status === "done");
    expect(done.output).toBe("image=true context=true");
    expect(await f.leftovers()).toEqual([]);
    expect(f.logs()).not.toMatch(/psd_[A-Za-z0-9_-]{20,}/);
  }));

  // PS-070 (and PS-069's lease on every call): a finish lost on the way is sent again, never turned into an error.
  it("answers while Antigravity's models are still being fetched, then reports them", () => withWorkerBridgeFixture(async (f) => {
    // `agy models` asks over the network for several seconds; a chat used to wait for it ("Waiting for your Mac").
    let release = "";
    await f.startBridge(async (dir) => {
      release = join(dir, "release");
      const agy = join(dir, "fake-agy.mjs");
      await writeFile(agy, `#!/usr/bin/env node
import { existsSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("9.9.9"); process.exit(0); }
while (!existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, 10));
console.log("gemini-probed-high   Gemini Probed (High)");
`);
      await chmod(agy, 0o755);
      const home = join(dir, "gemini");
      await mkdir(home);
      return { agents: ["claude", "antigravity"], antigravityBin: agy, antigravityHomes: { antigravity_personal: home } };
    });
    const id = await f.ask("Is line 3 right?");
    // Well inside the 8 s the bridge gives `agy models`, which can't answer before it is released.
    const done = await f.waitFor(() => f.job(id), (j) => j.status === "done", 6000);
    expect(done.output).toBe("image=true context=true");
    expect(f.logs()).not.toContain("accounts:");
    await writeFile(release, "");
    const probed = await f.waitFor(
      async () => (await call(f.t, "GET", "/api/chat/catalog")).body.accounts as { id: string; models: { id: string }[] }[] | null,
      (a) => !!a?.find((x) => x.id === "antigravity_personal")?.models.some((m) => m.id === "gemini-probed"),
    );
    expect(probed!.find((a) => a.id === "claude")).toBeTruthy();
  }));

  it("sends a lost finish again until the Worker has it, keeping the answer", () => withWorkerBridgeFixture(async (f) => {
    f.setLoseFinals(["before", "after"]);
    await f.startBridge();
    const id = await f.ask("Is line 3 right?");
    const done = await f.waitFor(() => f.job(id), (j) => j.status === "done", 20_000);
    expect(done.output).toBe("image=true context=true");
    await f.waitFor(async () => f.finals.length, (n) => n >= 3, 10_000);
    expect(f.finals.map((x) => x.status)).toEqual(["done", "done", "done"]);
    expect(new Set(f.finals.map((x) => x.claimId)).size).toBe(1);
    expect(f.finals[0].claimId).toMatch(/^clm_/);
    expect(f.finals.map((x) => x.output)).toEqual(Array(3).fill("image=true context=true"));
    expect(f.logs()).not.toMatch(/couldn't deliver/);
    // FT-011: the finish was sent again, the agent wasn't run again.
    expect(await f.agentRuns()).toHaveLength(1);
  }), 30_000);

  it("stops the agent when the user cancels", () => withWorkerBridgeFixture(async (f) => {
    await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.status === "running" && j.output.length > 0);
    await call(f.t, "POST", `/api/jobs/${id}/cancel`);
    await f.waitFor(async () => f.logs(), (l) => l.includes("cancelled by user"));
    expect((await f.job(id)).status).toBe("cancelled");
    await f.waitFor(f.leftovers, (l) => l.length === 0, 8000);
    // FT-011 (PS-035): no agent process outlives the cancel, and a late finish doesn't undo it.
    const pids = await f.agentRuns();
    expect(pids).toHaveLength(1);
    await f.waitFor(async () => pids.filter(alive), (l) => l.length === 0, 5000);
    await new Promise((r) => setTimeout(r, 80));
    expect((await f.job(id)).status).toBe("cancelled");
  }));

  it("keeps a question asked while the bridge is off queued, then answers it once the bridge starts (FT-011)", () => withWorkerBridgeFixture(async (f) => {
    const id = await f.ask("Is line 3 right?");
    await new Promise((r) => setTimeout(r, 80));
    const waiting = await f.job(id);
    expect(waiting.status).toBe("queued");
    expect(waiting.output ?? "").toBe("");
    await f.startBridge();
    const done = await f.waitFor(() => f.job(id), (j) => j.status === "done", 20_000);
    expect(done.output).toBe("image=true context=true");
    expect(await f.agentRuns()).toHaveLength(1);
  }));

  it("stops a running agent and exits 2 after revocation", () => withWorkerBridgeFixture(async (f) => {
    const token = await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.output.length > 0);
    const exited = new Promise<number | null>((r) => f.bridge()!.on("exit", r));
    for (const tk of (await call(f.t, "GET", "/api/tokens")).body.tokens) await call(f.t, "DELETE", `/api/tokens/${tk.id}`);
    expect(await exited).toBe(2);
    expect(f.logs()).not.toContain(token);
  }));

  it("abandons a job after ownership is lost (409) and goes on to the next", () => withWorkerBridgeFixture(async (f) => {
    await f.startBridge();
    const id = await f.ask("HANG please");
    await f.waitFor(() => f.job(id), (j) => j.output.length > 0);
    f.t.room.sql.exec("update jobs set claimed_by = 'other' where id = ?", id);
    const next = await f.ask("next question");
    await f.waitFor(() => f.job(next), (j) => j.status === "done", 20_000);
    expect((await f.job(id)).output).toBe("Checking line 3");
  }));
});
