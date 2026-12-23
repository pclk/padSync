import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CueBoard, cueFor } from "../bridge/cues";
import { agentCommand, parseAntigravityLine, parseClaudeLine, parseCodexLine, runAgent, type AgentCommand } from "../bridge/lib";

// The bridge's side of a quick spoken reply (docs/developer/09-chat-and-voice.md): the agent started while
// your words are transcribed, and cues for what it gets busy with.

/** An agent that prints when it started, then echoes its stdin. */
async function echoAgent(): Promise<AgentCommand> {
  const bin = join(await mkdtemp(join(tmpdir(), "padsync-early-")), "agent.mjs");
  await writeFile(bin, `#!/usr/bin/env node
const started = Date.now();
console.log("ready");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => console.log(JSON.stringify({ started, input })));
`);
  await chmod(bin, 0o755);
  return { bin, args: [], parse: (l) => (l ? { text: l } : null) };
}

describe("an agent started before its words are known", () => {
  it.concurrent("starts at once and is given the prompt when it comes", async () => {
    const command = await echoAgent();
    // Resolve the prompt only after the spawned agent reports it is up and running.
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const prompt = ready.then(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return "what is a bijection";
    });
    let sent = 0;
    const r = await runAgent({
      cwd: tmpdir(),
      prompt,
      command,
      timeoutMs: 10_000,
      onText: (t) => { if (t.includes("ready")) markReady(); },
      onPromptSent: () => (sent = Date.now()),
    });
    expect(r.status).toBe("done");
    const lastLine = r.output.trim().split("\n").at(-1)!;
    const out = JSON.parse(lastLine) as { started: number; input: string };
    expect(out.input).toBe("what is a bijection");
    // It was running while the words were still coming.
    expect(out.started).toBeLessThan(sent);
  });

  it.concurrent("goes, with the reason, when no words come", async () => {
    const command = await echoAgent();
    const r = await runAgent({ cwd: tmpdir(), prompt: Promise.reject(new Error("No speech was heard")), command, timeoutMs: 10_000, onText: () => {} });
    expect(r).toMatchObject({ status: "error", error: "No speech was heard" });
  });

  it.concurrent("waits for them when the prompt is an argument", async () => {
    const command = { ...(await echoAgent()), promptFlag: "--print" };
    const r = await runAgent({ cwd: tmpdir(), prompt: Promise.resolve("hi"), command, timeoutMs: 10_000, onText: () => {} });
    expect(r.status).toBe("done");
    // On the command line, not stdin.
    expect(JSON.parse(r.output.trim().split("\n").at(-1)!).input).toBe("");
  });

  it("has Claude wait for a stream-json message in dialogue, and Codex skip its summaries", () => {
    const claude = agentCommand("claude", {}, false, { dialogue: true });
    expect(claude.streamInput).toBe(true);
    expect(claude.args).toEqual(expect.arrayContaining(["--input-format", "stream-json"]));
    expect(agentCommand("claude", {}, false, {}).streamInput).toBeUndefined();
    expect(agentCommand("codex", {}, false, { dialogue: true }).args).toContain('model_reasoning_summary="none"');
    expect(agentCommand("codex", {}, false, {}).args).toContain('model_reasoning_summary="detailed"');
  });
});

describe("cues", () => {
  it("names the tool each CLI started", () => {
    expect(parseClaudeLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "server_tool_use", name: "web_search" } } }))).toEqual({ tool: true, toolName: "web_search" });
    expect(parseClaudeLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "WebSearch" }] } }))).toMatchObject({ tool: true, toolName: "WebSearch" });
    expect(parseCodexLine(JSON.stringify({ type: "item.started", item: { type: "web_search" } }))).toEqual({ tool: true, toolName: "web_search" });
    expect(parseAntigravityLine(JSON.stringify({ event: "step_update", step_update: { tool_name: "search_web" } }))).toEqual({ tool: true, toolName: "search_web" });
  });

  it("says searching for any CLI's web tools", () => {
    for (const t of ["WebSearch", "WebFetch", "web_search", "search_web", "read_url_content"]) expect(cueFor(t), t).toBe("search");
    expect(cueFor("Read")).toBe("look");
    expect(cueFor("mcp__padsync__spawn_agent")).toBe("consult");
    expect(cueFor("command_execution")).toBe("work");
  });

  it("hands each kind over once, to a device waiting or asking later", async () => {
    const board = new CueBoard();
    const waiting = board.wait("j", 0, 5_000);
    board.add("j", "search");
    board.add("j", "search");
    expect(await waiting).toEqual({ cues: ["search"], done: false });
    board.add("j", "look");
    expect(await board.wait("j", 1, 5_000)).toEqual({ cues: ["look"], done: false });
    const last = board.wait("j", 2, 5_000);
    board.end("j");
    expect(await last).toEqual({ cues: [], done: true });
    board.add("j", "work");
    expect(await board.wait("j", 0, 10)).toEqual({ cues: ["search", "look"], done: true });
  });

  it("stops waiting when the device goes", async () => {
    const board = new CueBoard();
    const ac = new AbortController();
    const waiting = board.wait("k", 0, 60_000, ac.signal);
    ac.abort();
    expect(await waiting).toEqual({ cues: [], done: false });
  });
});
