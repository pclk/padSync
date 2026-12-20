import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppClient } from "../bridge/codex-app-client";

// The persistent Codex app server for spoken turns (bridge/codex-app-client.ts), against a fake
// server speaking its newline JSON-RPC (no "jsonrpc" field) over real stdio.

const dir = mkdtempSync(join(tmpdir(), "padsync-codex-test-"));
const FAKE = join(dir, "fake-codex.mjs");
writeFileSync(FAKE, `
import { appendFileSync } from "node:fs";
const log = process.env.FAKE_LOG;
const mode = process.env.FAKE_MODE ?? "ok";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (mode === "die") process.exit(2);
let buf = "", threads = 0, turns = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    appendFileSync(log, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") {
      if (mode === "badinit") out({ id: m.id, error: { code: -1, message: "nope" } });
      else out({ id: m.id, result: { userAgent: "fake" } });
      out({ method: "configWarning", params: { summary: "x" } });
    } else if (m.method === "thread/start") {
      threads++;
      out({ id: m.id, result: { thread: { id: "t" + threads } } });
    } else if (m.method === "turn/start") {
      turns++;
      const threadId = m.params.threadId, turnId = "u" + turns;
      out({ id: m.id, result: { turn: { id: turnId, status: "inProgress" } } });
      out({ id: 99, method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
      out({ method: "mcpServer/startupStatus/updated", params: { threadId, name: "x" } });
      out({ method: "item/agentMessage/delta", params: { threadId: "someone-else", turnId, itemId: "i", delta: "NOT MINE" } });
      out({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "i", delta: "Turn " + turns } });
      out({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "i", delta: " reply." } });
      out({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: { inputTokens: 50, cachedInputTokens: turns > 1 ? 40 : 0, outputTokens: 5 }, total: {} } } });
      if (mode === "fail") out({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "quota" } } } });
      else out({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    }
  }
});
`);

const clients: CodexAppClient[] = [];
const make = (name: string, mode = "ok", extra: Partial<ConstructorParameters<typeof CodexAppClient>[0]> = {}) => {
  const c = new CodexAppClient({ bin: process.execPath, prefixArgs: [FAKE], env: { ...process.env, FAKE_LOG: join(dir, `${name}.log`), FAKE_MODE: mode }, handshakeMs: 3000, ...extra });
  clients.push(c);
  return c;
};
afterEach(() => {
  for (const c of clients.splice(0)) c.stop();
});
const sent = (name: string) => (existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const turn = (tail: string, key = "nb|s1") => ({ key, prefix: "STATIC PREFIX", tail, cwd: dir, effort: "low" });

describe("the Codex app server client", () => {
  it("shakes hands, starts a read-only thread once, and streams each turn's deltas", async () => {
    const c = make("ok");
    const seen: string[] = [];
    const a = await c.turn({ ...turn("why?"), onText: (t) => seen.push(t) });
    const b = await c.turn(turn("and then?"));
    expect(a).toMatchObject({ status: "done", output: "Turn 1 reply.", started: true });
    expect(b).toMatchObject({ status: "done", output: "Turn 2 reply.", started: false, usage: { inputTokens: 50, cachedInputTokens: 40, outputTokens: 5 } });
    expect(seen).toEqual(["Turn 1", "Turn 1 reply."]);
    let m = sent("ok");
    for (let i = 0; i < 20 && m.length < 7; i++) {
      await new Promise((r) => setTimeout(r, 10));
      m = sent("ok");
    }
    expect(m.map((x) => x.method ?? `reply:${x.id}`)).toEqual(["initialize", "initialized", "thread/start", "turn/start", "reply:99", "turn/start", "reply:99"]);
    expect(m.every((x) => !("jsonrpc" in x))).toBe(true);
    expect(m[2].params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", developerInstructions: "STATIC PREFIX" });
    expect(m[3].params.input[0]).toEqual({ type: "text", text: "why?", text_elements: [] });
    // The approval it asked for was declined.
    expect(m[4].error).toBeTruthy();
  });

  it("restores typed history only for a cold or divergent thread", async () => {
    const c = make("typed");
    for (const key of ["initial", "next", "different"]) {
      await c.turn({ ...turn("question", key), restore: "history ", nextKey: () => "next" });
    }
    const messages = sent("typed").filter(x => x.method === "turn/start");
    expect(messages.map(x => x.params.input[0].text)).toEqual(["history question", "question", "history question"]);
    expect(sent("typed").filter(x => x.method === "thread/start")).toHaveLength(2);
  });

  it("attaches images as local files and starts a new thread for another section", async () => {
    const c = make("img");
    await c.turn(turn("a"));
    const r = await c.turn({ ...turn("look", "nb|s2"), images: ["/tmp/ink.png"] });
    expect(r?.started).toBe(true);
    const starts = sent("img").filter((x) => x.method === "turn/start");
    expect(starts[1].params.input[1]).toEqual({ type: "localImage", path: "/tmp/ink.png" });
    expect(sent("img").filter((x) => x.method === "thread/start")).toHaveLength(2);
  });

  it("starts the server and thread early (warm), and the turn then uses them", async () => {
    const c = make("warm");
    expect(await c.warm({ key: "nb|s1", prefix: "STATIC PREFIX", cwd: dir })).toBe(true);
    expect(sent("warm").map((x) => x.method)).toEqual(["initialize", "initialized", "thread/start"]);
    expect(await c.turn(turn("now"))).toMatchObject({ status: "done", started: true });
    expect(sent("warm").filter((x) => x.method === "thread/start")).toHaveLength(1);
    expect(await make("warmdead", "die").warm({ key: "k", prefix: "p", cwd: dir })).toBe(false);
  });

  it("reports a failed turn as an error", async () => {
    expect(await make("fail", "fail").turn(turn("x"))).toMatchObject({ status: "error", error: "quota" });
  });

  it("falls back (null) when the server dies or refuses the handshake, and stays off for a while", async () => {
    let now = 0;
    const dead = make("die", "die", { now: () => now });
    expect(await dead.turn(turn("x"))).toBeNull();
    expect(dead.available).toBe(false);
    now += 11 * 60_000;
    expect(dead.available).toBe(true);
    const refused = make("badinit", "badinit");
    expect(await refused.turn(turn("x"))).toBeNull();
    expect(await make("nobin", "ok", { bin: join(dir, "missing-codex") }).turn(turn("x"))).toBeNull();
  });

  it("cancels a turn already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await make("cancel").turn({ ...turn("x"), signal: ac.signal })).toMatchObject({ status: "cancelled" });
  });
});

