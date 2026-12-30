import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followUpText, HarnessHub, insideDir, subLimitMs, subPrompt, verifyQuotes, type HarnessDeps, type SubRun, type Subtask } from "../bridge/harness";
import { harnessGuide, HARNESS_TOOLS } from "../bridge/harness-tools";
import { problemLines, runLimitNote } from "../bridge/lib";
import { clampEffort, defaultModels, effortsIn, findAgent, pipelinePolicy, resolvePolicy, type PolicyAccount, type SubagentPolicy } from "../bridge/subagent-policy";
import type { AccountUsage } from "../bridge/usage";

// The agent harness on the Mac (docs/developer/09-chat-and-voice.md): the sub-agent setting, the lead's tools and the
// pool, with sub-agent CLIs faked. Real Claude and Codex leads were checked by hand against these tools.

const accounts: PolicyAccount[] = [
  { id: "claude", agent: "claude", label: "Claude", models: [{ id: "opus", label: "Opus", efforts: ["low", "medium", "high", "max"], defaultEffort: "high" }, { id: "old", label: "Old", efforts: [], more: true }] },
  { id: "claude_work", agent: "claude", label: "Claude (work)", models: [{ id: "opus", label: "Opus", efforts: ["low", "high"] }] },
  { id: "codex_personal", agent: "codex", label: "Codex", models: [{ id: "gpt", label: "GPT", efforts: ["low", "medium", "high", "xhigh"] }] },
  { id: "antigravity", agent: "antigravity", label: "Gemini", models: [{ id: "gemini", label: "Gemini", efforts: [] }] },
];

describe("sub-agent setting", () => {
  it("requires a pipeline grant and restricts consultations to the selected login, models and efforts", () => {
    const pref = { enabled: true, models: { claude_work: { opus: { min: "low", max: "low" } } }, maxRunning: 1, maxPerTurn: 2 };
    expect(pipelinePolicy(accounts, { pref })).toBeNull(); // an older Worker sent chat settings
    expect(pipelinePolicy(accounts, { scope: "pipeline", pref: { enabled: true } })).toBeNull();
    expect(pipelinePolicy(accounts, { scope: "pipeline", pref: { ...pref, enabled: false } })).toBeNull();
    expect(pipelinePolicy(accounts, { scope: "pipeline", pref: { ...pref, models: {} } })?.enabled).toBe(false);
    expect(pipelinePolicy(accounts, { scope: "pipeline", pref })).toMatchObject({
      enabled: true, maxRunning: 1, maxPerTurn: 2,
      agents: [{ ref: "claude_work/opus", efforts: ["low"], defaultEffort: "low" }],
    });
  });

  it("defaults to every model the chat offers on personal logins, at any effort", () => {
    expect(defaultModels(accounts)).toEqual({
      claude: { opus: { min: "low", max: "max" } },
      codex_personal: { gpt: { min: "low", max: "xhigh" } },
      antigravity: { gemini: { min: "low", max: "ultra" } },
    });
    // Models hidden from the chat aren't offered either.
    expect(defaultModels(accounts, { codex_personal: ["gpt"] }).codex_personal).toBeUndefined();
  });

  it("keeps the models and efforts the setting allows, with a default inside the range", () => {
    const p = resolvePolicy(accounts, { models: { claude: { opus: { min: "low", max: "medium" } }, codex_personal: { gpt: { min: "max", max: "ultra" } } }, maxRunning: 99 });
    expect(p.agents).toEqual([expect.objectContaining({ ref: "claude/opus", efforts: ["low", "medium"], defaultEffort: "medium" })]);
    expect(p).toMatchObject({ enabled: true, maxRunning: 6, maxPerTurn: 6 });
    expect(resolvePolicy(accounts, { enabled: false }).enabled).toBe(false);
    expect(resolvePolicy(accounts, { models: {} }).enabled).toBe(false);
  });

  it("clamps effort to the nearest allowed, ties going lower", () => {
    expect(effortsIn(["max", "low", "high"], { min: "medium", max: "max" })).toEqual(["high", "max"]);
    expect(clampEffort(["low", "high"], "medium")).toBe("low");
    expect(clampEffort(["medium", "high"], "max")).toBe("high");
    expect(clampEffort(["medium"], "bogus")).toBeUndefined();
  });

  it("finds an agent by ref, or by model when only one login has it", () => {
    const p = resolvePolicy(accounts, { models: { claude: { opus: { min: "low", max: "max" } }, claude_work: { opus: { min: "low", max: "high" } }, codex_personal: { gpt: { min: "low", max: "high" } } } });
    expect(findAgent(p, "gpt")).toMatchObject({ ref: "codex_personal/gpt" });
    expect(findAgent(p, "opus")).toEqual({ error: expect.stringContaining("more than one login") });
    expect(findAgent(p, "gemini")).toEqual({ error: expect.stringContaining("isn't allowed") });
  });
});

describe("the lead's tools", () => {
  it("are listed with schemas, and the prompt guide names the allowed agents and the cap", () => {
    expect(HARNESS_TOOLS.map((t) => t.name)).toEqual(["list_agents", "usage_limits", "spawn_agent", "wait", "check_task", "cancel_task", "verify_quotes", "inspect_pdf_page", "crop_and_annotate_figure", "emit_page_callout"]);
    const g = harnessGuide({ toolPrefix: "mcp__padsync__", agents: [{ ref: "codex_personal/gpt", efforts: [] }], maxPerTurn: 4 });
    expect(g).toContain("mcp__padsync__spawn_agent");
    expect(g).toContain("codex_personal/gpt");
    expect(g).toContain("At most 4 per turn");
    expect(harnessGuide({ toolPrefix: "", agents: [], maxPerTurn: 1, voice: true })).toContain("spoken conversation");
  });

  it("tell the lead its run's real time limit, and leave out background work where it isn't allowed", () => {
    const g = harnessGuide({ toolPrefix: "", agents: [], maxPerTurn: 2, runMinutes: 15 });
    expect(g).toContain("stopped after 15 minutes");
    expect(g).toContain("run_minutes_left");
    expect(g).toContain("background: true");
    const step = harnessGuide({ toolPrefix: "", agents: [], maxPerTurn: 2, runMinutes: 20, background: false });
    expect(step).toContain("stopped after 20 minutes");
    expect(step).not.toContain("background: true");
  });

  it("runs are told when they stop, and a pipeline step's reported problems become short lines", () => {
    expect(runLimitNote(15 * 60_000, new Date(2026, 0, 1, 9, 50))).toContain("stopped after 15 minutes (at 10:05, this Mac's time)");
    expect(problemLines("- notes.pdf is missing\n\n2. the tree has no week 3\n  * " + "x".repeat(400))).toEqual([
      "notes.pdf is missing",
      "the tree has no week 3",
      `${"x".repeat(299)}…`,
    ]);
    expect(problemLines("")).toEqual([]);
  });

  it("stop a sub-agent the lead waits for before the lead's own run ends; background ones keep the full limit", () => {
    const now = 1_000_000;
    expect(subLimitMs(now + 15 * 60_000, false, now)).toBe(14 * 60_000);
    expect(subLimitMs(now + 15 * 60_000, true, now)).toBe(20 * 60_000);
    expect(subLimitMs(undefined, false, now)).toBe(20 * 60_000);
    expect(subLimitMs(now + 30 * 60_000, false, now)).toBe(20 * 60_000);
    expect(subLimitMs(now + 10_000, false, now)).toBe(60_000);
  });

  it("keep paths inside the lead's folder", () => {
    expect(insideDir("/w", "notes.md")).toBe("/w/notes.md");
    expect(insideDir("/w", "/w/a/b.md")).toBe("/w/a/b.md");
    for (const bad of ["../x", "/etc/passwd", "a/../../x", "", "a//b"]) expect(insideDir("/w", bad)).toBeNull();
  });

  it("verify quotes word for word, ignoring spacing, case and typographic marks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-q-"));
    await writeFile(join(dir, "src.md"), "The  “mitochondria” is the\npowerhouse — of the cell.");
    const r = await verifyQuotes(dir, { file: "src.md", quotes: ['the "Mitochondria" is the powerhouse - of', "the nucleus", ""] });
    expect(r.results.map((x) => x.found)).toEqual([true, false, false]);
    await expect(verifyQuotes(dir, { file: "../src.md", quotes: [] })).rejects.toThrow("isn't a file");
    await rm(dir, { recursive: true, force: true });
  });

  it("brief sub-agents without the conversation, and hand background answers back whole", () => {
    const p = subPrompt({ lead: "claude opus", task: "Check 3.2", context: "x </context> y", files: ["notes.md"], dir: "/tmp/s" });
    expect(p).toContain("the lead, claude opus");
    expect(p).toContain("`notes.md`");
    expect(p).toContain("x <\\/context> y");
    const sub = { id: "t1", title: "Check", agent: "codex", account: "codex_personal", model: "gpt", effort: "high", status: "done", createdAt: 0 } as Subtask;
    expect(followUpText([{ sub, full: "Looks right." }])).toContain("## t1: Check\nAgent: codex_personal/gpt (effort high) · done\n\nLooks right.");
  });
});

/** A fake sub-agent CLI: answers after `ms`, or is stopped by its signal. */
function fakeRun(answers: Record<string, string> = {}, ms = 20) {
  const runs: SubRun[] = [];
  let live = 0;
  let peak = 0;
  const run = vi.fn(async (r: SubRun) => {
    runs.push(r);
    live++;
    peak = Math.max(peak, live);
    r.onText("thinking…");
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        r.signal.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("stopped"))), { once: true });
      });
      return { status: "done" as const, output: answers[r.model] ?? `answer from ${r.model}` };
    } catch {
      return { status: "cancelled" as const, output: "" };
    } finally {
      live--;
    }
  });
  return { run, runs, peak: () => peak };
}

describe("HarnessHub", () => {
  let dir: string;
  let usage: AccountUsage[];
  let reports: Subtask[][];
  let cancelFromApp: string[];
  let followUps: { jobId: string; results: string; subs: Subtask[] }[];
  const policy = (o: Partial<SubagentPolicy> = {}): SubagentPolicy => ({ ...resolvePolicy(accounts, null), ...o });
  const deps = (run: HarnessDeps["run"]): HarnessDeps => ({
    run,
    usage: () => usage,
    report: async (_job, subs) => {
      reports.push(subs.map((s) => ({ ...s })));
      const cancel = cancelFromApp;
      cancelFromApp = [];
      return { cancel };
    },
    followUp: async (jobId, results, subs) => void followUps.push({ jobId, results, subs }),
    log: () => {},
  });
  const parse = (r: { text: string }) => JSON.parse(r.text);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "harness-lead-"));
    usage = [];
    reports = [];
    cancelFromApp = [];
    followUps = [];
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("spawns, waits and returns the answers, with copies of the files it was given", async () => {
    await mkdir(join(dir, "notes"));
    await writeFile(join(dir, "notes/a.md"), "notes");
    const f = fakeRun({ gpt: "proof holds" });
    const hub = new HarnessHub(deps(f.run));
    const { session } = await hub.open({ jobId: "j1", dir, leadAgent: "claude opus", policy: policy(), webSearch: false, signal: new AbortController().signal });
    const a = parse(await hub.call(session, "spawn_agent", { agent: "codex_personal/gpt", effort: "max", title: "Proof", task: "Check it", files: ["notes/a.md"] }));
    expect(a).toEqual({ id: "t1", agent: "codex_personal/gpt", effort: "xhigh", status: "started", background: false, note: "effort max isn't allowed for it; using xhigh" });
    const w = parse(await hub.call(session, "wait", {}));
    expect(w.tasks).toEqual([{ id: "t1", agent: "codex_personal/gpt", effort: "xhigh", status: "done", answer: "proof holds" }]);
    expect(f.runs[0]).toMatchObject({ agent: "codex", account: "codex_personal", effort: "xhigh" });
    expect(f.runs[0].prompt).toContain("`notes/a.md`");
    await hub.close(session, true);
    expect(reports.flat().at(-1)).toMatchObject({ id: "t1", status: "done", output: "proof holds", title: "Proof" });
  });

  it("refuses what the setting, the caps and the plan limits don't allow", async () => {
    const hub = new HarnessHub(deps(fakeRun().run));
    const { session } = await hub.open({ jobId: "j", dir, leadAgent: "x", policy: policy({ maxPerTurn: 1 }), webSearch: false, signal: new AbortController().signal });
    expect((await hub.call(session, "spawn_agent", { agent: "claude_work/opus", task: "t" })).isError).toBe(true);
    expect((await hub.call(session, "spawn_agent", { agent: "claude/opus", task: " " })).isError).toBe(true);
    expect((await hub.call(session, "spawn_agent", { agent: "claude/opus", task: "t", files: ["../../etc/passwd"] })).isError).toBeFalsy();
    // That one failed on its file, but still counted toward the turn's cap.
    expect((await hub.call(session, "spawn_agent", { agent: "claude/opus", task: "t" })).text).toContain("the most allowed");
    expect(parse(await hub.call(session, "wait", {})).tasks[0]).toMatchObject({ status: "error", error: expect.stringContaining("isn't a file") });
    await hub.close(session, true);

    usage = [{ account: "codex_personal", agent: "codex", at: Date.now(), windows: [{ id: "w", label: "Week", usedPercent: 99, windowMins: 10_080 }] }];
    const s2 = (await hub.open({ jobId: "j2", dir, leadAgent: "x", policy: policy(), webSearch: false, signal: new AbortController().signal })).session;
    expect((await hub.call(s2, "spawn_agent", { agent: "gpt", task: "t" })).text).toContain("at its plan's limit");
    const listed = parse(await hub.call(s2, "list_agents", {}));
    expect(listed.agents.find((a: { agent: string }) => a.agent === "codex_personal/gpt").usage).toBe("AT ITS LIMIT: nothing left");
    expect(listed.agents.find((a: { agent: string }) => a.agent === "antigravity/gemini").usage).toBe("not reported");
    expect(parse(await hub.call(s2, "usage_limits", {})).logins[0]).toMatchObject({ login: "codex_personal", at_limit: true, left_now_percent: 0, windows: [{ window: "Week", left_percent: 0, used_percent: 99 }] });
    await hub.close(s2, true);
  });

  it("runs no more at once than the lead's limit and the login's slots", async () => {
    const f = fakeRun({}, 30);
    const hub = new HarnessHub(deps(f.run), { perAccount: 2, total: 4 });
    const { session } = await hub.open({ jobId: "j", dir, leadAgent: "x", policy: policy({ maxRunning: 3, maxPerTurn: 6 }), webSearch: false, signal: new AbortController().signal });
    for (let i = 0; i < 5; i++) await hub.call(session, "spawn_agent", { agent: "gpt", task: `t${i}` });
    const w = parse(await hub.call(session, "wait", { timeout_sec: 5 }));
    expect(w.tasks.map((t: { status: string }) => t.status)).toEqual(["done", "done", "done", "done", "done"]);
    expect(f.peak()).toBe(2);
    await hub.close(session, true);
  });

  it("stops a sub-agent the lead or the student cancels, and the rest when the turn stops", async () => {
    const f = fakeRun({}, 10_000);
    const hub = new HarnessHub(deps(f.run));
    const turn = new AbortController();
    const { session } = await hub.open({ jobId: "j", dir, leadAgent: "x", policy: policy(), webSearch: false, signal: turn.signal });
    await hub.call(session, "spawn_agent", { agent: "gpt", task: "a" });
    await hub.call(session, "spawn_agent", { agent: "claude/opus", task: "b" });
    await hub.call(session, "spawn_agent", { agent: "gpt", task: "c" });
    await vi.waitFor(() => expect(f.runs).toHaveLength(3));
    expect((await hub.call(session, "cancel_task", { id: "t1" })).text).toBe("Cancelled.");
    cancelFromApp = ["t2"];
    await session.flush(true);
    const w = parse(await hub.call(session, "wait", { ids: ["t1", "t2"], timeout_sec: 2 }));
    expect(w.tasks.map((t: { status: string; error: string }) => [t.status, t.error])).toEqual([["cancelled", "cancelled by the lead"], ["cancelled", "cancelled in padSync"]]);
    expect(parse(await hub.call(session, "check_task", { id: "t3" }))).toMatchObject({ status: "running", so_far: "thinking…" });
    turn.abort();
    await hub.close(session, false);
    expect(session.tasks.get("t3")!.sub.status).toBe("cancelled");
    // The token stops working with the turn.
    expect(hub["sessions"].size).toBe(0);
  });

  it("lets background sub-agents outlive the turn and hands their answers back", async () => {
    const f = fakeRun({ gpt: "derivation checks out" }, 50);
    const hub = new HarnessHub(deps(f.run));
    const { session } = await hub.open({ jobId: "j7", dir, leadAgent: "x", policy: policy(), webSearch: false, signal: new AbortController().signal });
    await hub.call(session, "spawn_agent", { agent: "gpt", task: "long check", background: true });
    await hub.call(session, "spawn_agent", { agent: "claude/opus", task: "forgotten" });
    await hub.close(session, true);
    // The one the lead didn't wait for stopped; the background one went on.
    expect(session.tasks.get("t2")!.sub).toMatchObject({ status: "cancelled", error: "the lead finished without waiting for it" });
    await vi.waitFor(() => expect(followUps).toHaveLength(1));
    expect(followUps[0].jobId).toBe("j7");
    expect(followUps[0].results).toContain("derivation checks out");
    expect(followUps[0].subs.map((s) => s.id)).toEqual(["t1"]);
  });

  it("serves calls over localhost to the token's session only, through the MCP server", async () => {
    const hub = new HarnessHub(deps(fakeRun().run));
    const { url, token, session } = await hub.open({ jobId: "j", dir, leadAgent: "x", policy: policy(), webSearch: false, signal: new AbortController().signal });
    const post = (tok: string, body: unknown) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
    expect((await post("nope", { tool: "list_agents" })).status).toBe(401);
    expect(await (await post(token, { tool: "nope" })).json()).toEqual({ text: "No tool nope.", isError: true });

    // The MCP server a lead's CLI starts, speaking JSON-RPC over stdio.
    const mcp = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(__dirname, "../bridge/harness-mcp.ts")], { env: { ...process.env, PADSYNC_HARNESS_URL: url, PADSYNC_HARNESS_TOKEN: token } });
    const lines: Record<string, unknown>[] = [];
    let buf = "";
    mcp.stdout.on("data", (c: Buffer) => {
      buf += c.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        lines.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
      }
    });
    const rpc = (id: number, method: string, params: unknown = {}) => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    rpc(1, "initialize", { protocolVersion: "2025-06-18" });
    rpc(2, "tools/list");
    rpc(3, "tools/call", { name: "spawn_agent", arguments: { agent: "gpt", task: "hi" } });
    await vi.waitFor(() => expect(lines).toHaveLength(3), { timeout: 5000 });
    const byId = (id: number) => lines.find((l) => l.id === id) as { result: Record<string, unknown> };
    expect(byId(1).result.serverInfo).toEqual({ name: "padsync", version: "1" });
    expect((byId(2).result.tools as unknown[]).length).toBe(HARNESS_TOOLS.length);
    expect(JSON.parse((byId(3).result.content as { text: string }[])[0].text)).toMatchObject({ id: "t1", status: "started" });
    mcp.stdin.end();
    await hub.close(session, true);
    expect((await post(token, { tool: "list_agents" })).status).toBe(401);
  });
});

describe("a follow-up turn", () => {
  it("can't send sub-agents to the background again, so the chain ends", async () => {
    const hub = new HarnessHub({ run: async () => ({ status: "done", output: "ok" }), usage: () => [], report: async () => ({}), followUp: async () => {}, log: () => {} });
    const { session } = await hub.open({ jobId: "j", dir: tmpdir(), leadAgent: "x", policy: resolvePolicy(accounts, null), webSearch: false, signal: new AbortController().signal, noBackground: true });
    const r = JSON.parse((await hub.call(session, "spawn_agent", { agent: "gpt", task: "t", background: true })).text);
    expect(r).toMatchObject({ background: false, note: expect.stringContaining("wait for this one here") });
    await hub.close(session, true);
  });
});
