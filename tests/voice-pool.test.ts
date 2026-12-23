import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { VoicePool, VoiceQuotaError, replayMessage, usageOf, userMessage, voiceWorkerArgs } from "../bridge/voice-pool";
import { dialogueParts } from "../bridge/lib";

// The warm voice workers (bridge/voice-pool.ts), against a fake `claude` that speaks stream-json over
// real stdio: multi-turn streaming, idle reaping, crash and respawn with the conversation replayed,
// and events it doesn't know.

const dir = mkdtempSync(join(tmpdir(), "padsync-voice-test-"));
const FAKE = join(dir, "fake-claude.mjs");
writeFileSync(FAKE, `
import { appendFileSync, existsSync, readdirSync } from "node:fs";
const log = process.env.FAKE_LOG;
appendFileSync(log, JSON.stringify({ start: true, args: process.argv.slice(2), cwd: process.cwd(), git: existsSync(".git/HEAD"), mds: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", session_id: "s1" });
let n = 0, buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const msg = JSON.parse(line);
    n++;
    const content = msg.message.content;
    const text = content.find((b) => b.type === "text").text;
    const images = content.filter((b) => b.type === "image").length;
    appendFileSync(log, JSON.stringify({ turn: n, text, images }) + "\\n");
    if (process.env.FAKE_CRASH_ONCE && n === 2 && !existsSync(process.env.FAKE_CRASH_ONCE)) {
      appendFileSync(process.env.FAKE_CRASH_ONCE, "x");
      process.exit(3);
    }
    out({ type: "rate_limit_event", whatever: { nested: true } });
    out({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 9 } } } });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "brand_new_delta", stuff: 1 } } });
    out({ type: "mystery", subtype: "unheard-of" });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Reply " + n } } });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: (images ? " with ink" : "") + "." } } });
    out({ type: "result", subtype: "success", result: "Reply " + n + (images ? " with ink" : "") + ".", usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: n > 1 ? 900 : 0, cache_creation_input_tokens: n > 1 ? 0 : 900 } });
  }
});
process.stdin.on("end", () => process.exit(0));
`);

const pools: VoicePool[] = [];
const make = (o: ConstructorParameters<typeof VoicePool>[0] = {}) => {
  const p = new VoicePool({ bin: process.execPath, prefixArgs: [FAKE], ...o });
  pools.push(p);
  return p;
};
afterAll(async () => {
  for (const p of pools.splice(0)) await p.closeAll();
});

const logFile = (name: string) => join(dir, `${name}.log`);
const events = (name: string) => (existsSync(logFile(name)) ? readFileSync(logFile(name), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const parts = (said: string) => dialogueParts(said, [{ path: "notebook.md", text: "# Equivalence relations\nA relation is reflexive when..." }, { path: "study.md", text: "## Concept Context\n- This concept: low" }]);
const turn = (name: string, said: string, extra: Partial<Parameters<VoicePool["turn"]>[0]> = {}) => {
  const { prefix, tail } = parts(said);
  return { key: "nb1|s1|claude|haiku", prefix, tail, said, account: "claude", env: { ...process.env, FAKE_LOG: logFile(name) }, ...extra };
};

describe("the warm voice worker", () => {
  it.concurrent("streams several turns through one process, sending the prefix once", async () => {
    const pool = make();
    const seen: string[] = [];
    const a = await pool.turn(turn("multi", "why is it reflexive", { onText: (t) => seen.push(t) }));
    const b = await pool.turn(turn("multi", "and symmetric?"));
    expect(a).toMatchObject({ status: "done", output: "Reply 1.", started: true });
    expect(b).toMatchObject({ status: "done", output: "Reply 2.", started: false });
    expect(seen).toEqual(["Reply 1", "Reply 1."]);
    expect(b.usage).toEqual({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 });
    const ev = events("multi");
    expect(ev.filter((e) => e.start)).toHaveLength(1);
    const [t1, t2] = ev.filter((e) => e.turn);
    expect(t1.text.startsWith(parts("x").prefix)).toBe(true);
    expect(t2.text).toBe(parts("and symmetric?").tail);
    expect(t2.text).not.toContain("DIALOGUE");
  });

  it.concurrent("starts isolated: a private folder with an empty .git/HEAD, CLAUDE.md files off, never --bare", async () => {
    const pool = make();
    await pool.turn(turn("iso", "hello", { model: "claude-opus-5-5", effort: "low" }));
    const start = events("iso").find((e) => e.start);
    expect(start.git).toBe(true);
    expect(start.mds).toBe("1");
    expect(start.args).not.toContain("--bare");
    expect(start.args).toEqual(expect.arrayContaining(["--input-format", "stream-json", "--model", "claude-opus-5-5", "--effort", "low", "--strict-mcp-config", "--no-session-persistence"]));
    expect(statSync(start.cwd).mode & 0o777).toBe(0o700);
  });

  it.concurrent("reaps an idle worker, and the next turn replays the conversation to a fresh one", async ({ expect }) => {
    const pool = make({ ttlMs: 25 });
    await pool.turn(turn("idle", "first thing"));
    await expect.poll(() => pool.keys(), { interval: 10, timeout: 2000 }).toEqual([]);
    const r = await pool.turn(turn("idle", "second thing"));
    expect(r).toMatchObject({ status: "done", started: true });
    const second = events("idle").filter((e) => e.turn)[1];
    expect(second.text).toContain("Earlier in this spoken conversation");
    expect(second.text).toContain("Student: first thing\nYou: Reply 1.");
    expect(second.text.startsWith(parts("x").prefix)).toBe(true);
    expect(events("idle").filter((e) => e.start)).toHaveLength(2);
  });

  it.concurrent("starts a crashed worker again and replays the conversation, invisibly to the student", async () => {
    const pool = make();
    const flag = join(dir, "crashed-once");
    const env = { ...process.env, FAKE_LOG: logFile("crash"), FAKE_CRASH_ONCE: flag };
    await pool.turn(turn("crash", "one", { env }));
    const r = await pool.turn(turn("crash", "two", { env }));
    expect(r).toMatchObject({ status: "done", output: "Reply 1.", respawned: true });
    const replayed = events("crash").filter((e) => e.turn).pop();
    expect(replayed.text).toContain("Student: one\nYou: Reply 1.");
    expect(replayed.text.endsWith("What I just said:\ntwo")).toBe(true);
  });

  it.concurrent("closes the other section's worker on a section switch", async () => {
    const pool = make();
    await pool.turn(turn("switch", "a"));
    await pool.turn(turn("switch", "b", { key: "nb1|s2|claude|haiku" }));
    expect(pool.keys()).toEqual(["nb1|s2|claude|haiku"]);
  });

  it.concurrent("sends images in the same user message", async () => {
    const pool = make();
    const r = await pool.turn(turn("img", "look at what I wrote", { images: [{ mime: "image/png", base64: "iVBORw0KGgo=" }] }));
    expect(r).toMatchObject({ output: "Reply 1 with ink.", sawImage: true });
  });

  it.concurrent("refuses a turn for a login under 1% of its plan", async () => {
    const pool = make({ leftPercent: (a) => (a === "claude" ? 0.5 : 50) });
    await expect(pool.turn(turn("quota", "hi"))).rejects.toBeInstanceOf(VoiceQuotaError);
    expect(events("quota")).toEqual([]);
    await expect(pool.turn(turn("quota", "hi", { account: "claude_work" }))).resolves.toMatchObject({ status: "done" });
  });

  it.concurrent("stops the worker when the turn is cancelled", async () => {
    const pool = make();
    const ac = new AbortController();
    ac.abort();
    expect(await pool.turn(turn("cancel", "hi", { signal: ac.signal }))).toMatchObject({ status: "cancelled" });
  });
});

describe("its pieces", () => {
  it("leaves out flags this Claude Code lacks", () => {
    const a = voiceWorkerArgs({ model: "haiku", effort: "low", mcpConfig: "/x/mcp.json", flags: new Set(["--no-session-persistence"]) });
    expect(a).not.toContain("--exclude-dynamic-system-prompt-sections");
    expect(a).toContain("--no-session-persistence");
    expect(a).toContain("--include-partial-messages");
    expect(a).not.toContain("--bare");
    expect(voiceWorkerArgs({ model: "haiku", effort: "low", mcpConfig: "m" })).toContain("--exclude-dynamic-system-prompt-sections");
  });

  it("has no fixed fast model: with none picked, the CLI's default model and effort", () => {
    const a = voiceWorkerArgs({ mcpConfig: "m" });
    expect(a).not.toContain("--model");
    expect(a).not.toContain("--effort");
  });

  it.concurrent("checks the optional flags once, lazily, from --help", async () => {
    const help = join(dir, "fake-help.mjs");
    writeFileSync(help, `process.stdout.write("--no-session-persistence  Don't save\\n"); process.exit(0);`);
    const sh = join(dir, "claude-help.sh");
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${help}" "$@"\n`, { mode: 0o755 });
    const { probeClaudeFlags } = await import("../bridge/voice-pool");
    expect([...(await probeClaudeFlags(sh))]).toEqual(["--no-session-persistence"]);
    expect([...(await probeClaudeFlags(join(dir, "no-such-claude")))]).toEqual([]);
    let probes = 0;
    const pool = make({ flags: async () => (probes++, new Set<string>()) });
    await pool.turn(turn("lazy", "a"));
    await pool.turn(turn("lazy", "b", { key: "other" }));
    expect(probes).toBe(1);
    const start = events("lazy").find((e) => e.start);
    expect(start.args).not.toContain("--no-session-persistence");
  });

  it("reads token usage from a result and ignores anything else", () => {
    expect(usageOf(JSON.stringify({ type: "result", usage: { input_tokens: 3, cache_read_input_tokens: 2, junk: "x" } }))).toEqual({ input_tokens: 3, cache_read_input_tokens: 2 });
    expect(usageOf("not json")).toBeUndefined();
    expect(usageOf(JSON.stringify({ type: "assistant" }))).toBeUndefined();
  });

  it("builds the replay and the message", () => {
    expect(replayMessage("P", [], "T")).toBe("P\n\nT");
    expect(JSON.parse(userMessage("hi", [{ mime: "image/png", base64: "AA" }])).message.content.map((c: { type: string }) => c.type)).toEqual(["image", "text"]);
  });
});
