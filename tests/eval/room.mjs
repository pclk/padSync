// The Worker's room in this process and the real bridge (bridge/padsync-bridge.ts) beside it, on this
// Mac's own Claude and Codex logins, for tests/eval/dialogue.eval.ts. A vitest globalSetup: the test
// itself runs in jsdom, where the client's code lives, and gets here over HTTP as a device does.
// The room is in memory and the bridge's config is its own, so p.siew.dev and the bridge that
// runs in the background are never touched.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRoom } from "../helpers/room";
import { bridgeToken } from "../helpers/room-api";
import { cleanEnv } from "./env.mjs";

export default async function setup({ provide }) {
  const run = JSON.parse(process.env.PADSYNC_DIALOGUE_EVAL ?? "null");
  if (!run) throw new Error("Start this with node scripts/dialogue-eval.mjs");
  const room = testRoom();
  // Its jobs run on your logins, so another page in a browser must not be able to queue one.
  const key = randomBytes(24).toString("hex");
  const server = createServer(async (req, out) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const device = req.headers["x-eval-key"] === key;
    if (!device && !req.headers.authorization) return out.writeHead(401).end("{}");
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => ["authorization", "content-type"].includes(k)));
    const res = await room.fetch(req.url, { method: req.method, headers, ...(device ? { as: "session" } : {}), body: chunks.length ? Buffer.concat(chunks) : undefined });
    out.writeHead(res.status, Object.fromEntries(res.headers)).end(Buffer.from(await res.arrayBuffer()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://localhost:${server.address().port}`;

  const dir = await realpath(await mkdtemp(join(tmpdir(), "padsync-dialogue-eval-")));
  await mkdir(join(dir, "tmp"));
  const { token } = await bridgeToken(room, "eval");
  const config = join(dir, "bridge.json");
  await writeFile(config, JSON.stringify({
    server: base, token, agents: ["claude", "codex"], sources: false, lectern: false, calendar: false, usageProbeMins: 0,
    speech: run.voice ? { voice: false } : false,
  }), { mode: 0o600 });
  const log = join(run.out, "bridge.log");
  const bridge = spawn(process.execPath, [join(import.meta.dirname, "../../bridge/padsync-bridge.ts"), "run"], {
    env: { ...cleanEnv(), TMPDIR: join(dir, "tmp"), PADSYNC_BRIDGE_CONFIG: config, PADSYNC_BRIDGE_POLL_MS: "250", PADSYNC_BRIDGE_FOLLOW_UP_POLL_MS: "250" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  for (const s of [bridge.stdout, bridge.stderr]) s.on("data", (d) => { said += d; appendFileSync(log, d); });
  const exited = new Promise((r) => bridge.once("exit", r));
  const stop = async () => {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill("SIGTERM");
    await exited;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  for (const end = Date.now() + 60_000; !said.includes(" polling "); await new Promise((r) => setTimeout(r, 100))) {
    if (bridge.exitCode === null && Date.now() < end) continue;
    await stop();
    throw new Error(`The bridge didn't start:\n${said}`);
  }
  provide("room", { base, key });
  return stop;
}
