import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dialoguePartsOf } from "../bridge/speech-text";
import { buildBundlePrompt, cleanOptions, dialogueParts, DIALOGUE_GUIDE } from "../bridge/lib";
import { HARNESS_TOOLS, sortedTools } from "../bridge/harness-tools";
import { inkNote, routeJob, runLiveVoice } from "../bridge/live-voice";
import { VoiceQuotaError, type VoicePool } from "../bridge/voice-pool";
import type { CodexAppClient } from "../bridge/codex-app-client";

// Dual-speed routing (bridge/live-voice.ts) and the byte-stable static prefix of a spoken turn
// (bridge/lib.ts dialogueParts) that the provider's prompt cache depends on.

const page = { path: "notebook.md", text: "# Equivalence relations\nA relation R on A is reflexive if every a R a." };
const sheet = { path: "reading.md", text: "Chapter 5" };
const study = (n: number) => ({ path: "study.md", text: `## Concept Context\n- This concept: low, mastery ${n}%` });

describe("the static prefix", () => {
  it("is byte-identical across turns: no paths, times or counters before the tail", () => {
    const a = dialogueParts("why is it reflexive", [study(40), page, sheet], { list: ["- `/tmp/padsync-job-abc/notebook.md`: page"], dir: "/tmp/padsync-job-abc", inlined: true });
    const b = dialogueParts("and transitive? it's 10:42", [sheet, study(55), page], { list: ["- `/tmp/padsync-job-xyz/notebook.md`: page"], dir: "/tmp/padsync-job-xyz", inlined: true, notes: ["(note)"] });
    expect(a.prefix).toBe(b.prefix);
    expect(a.prefix).not.toMatch(/padsync-job|\/tmp|study\.md|\d{1,2}:\d{2}|\d{10,}/);
    // Role and guide first, then the page's static files sorted by path.
    expect(a.prefix.indexOf(DIALOGUE_GUIDE)).toBeLessThan(a.prefix.indexOf('<file path="notebook.md">'));
    expect(a.prefix.indexOf('<file path="notebook.md">')).toBeLessThan(a.prefix.indexOf('<file path="reading.md">'));
    // The dynamic tail: the file list, study.md, notes, and the words last.
    expect(b.tail).toMatch(/padsync-job-xyz[\s\S]*<file path="study.md">[\s\S]*\(note\)\n\nWhat I just said:\nand transitive\? it's 10:42$/);
  });

  it("starts every one-shot spoken prompt too, whatever the job folder", () => {
    const files = [{ path: "notebook.md", mime: "text/markdown" as const, text: page.text }, { path: "study.md", mime: "text/markdown" as const, text: study(1).text }];
    const one = buildBundlePrompt("first", { dir: "/tmp/job-1", files, out: undefined }, "claude", { dialogue: true }, [page, study(1)]);
    const two = buildBundlePrompt("second", { dir: "/var/job-2", files, out: undefined }, "claude", { dialogue: true }, [page, study(2)]);
    const { prefix } = dialogueParts("", [page]);
    expect(one.startsWith(prefix)).toBe(true);
    expect(two.startsWith(prefix)).toBe(true);
  });

  it("lists the harness tools alphabetically, every time", () => {
    const names = sortedTools().map((t) => t.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names)).toEqual(new Set(HARNESS_TOOLS.map((t) => t.name)));
    expect(JSON.stringify(sortedTools())).toBe(JSON.stringify(sortedTools([...HARNESS_TOOLS].reverse())));
  });

  it("is what the harness MCP server answers to tools/list", async () => {
    const child = spawn(process.execPath, [join(__dirname, "../bridge/harness-mcp.ts")], { stdio: ["pipe", "pipe", "pipe"] });
    const out = await new Promise<string>((resolve) => {
      let buf = "";
      child.stdout.on("data", (c) => {
        buf += c;
        if (buf.includes("\n")) resolve(buf.split("\n")[0]);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    });
    child.kill();
    const names = (JSON.parse(out).result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual([...names].sort());
  });
});

describe("routing", () => {
  it("sends spoken chat turns to Tier 1, everything else to Tier 2", () => {
    expect(routeJob({ kind: "chat", agent: "claude" }, { dialogue: true }, undefined, false)).toEqual({ tier: "live-voice", route: "claude-pool" });
    expect(routeJob({ kind: "chat", agent: "codex" }, { dialogue: true }, {}, false)).toEqual({ tier: "live-voice", route: "codex-app" });
    // Antigravity only when chosen, one-shot; a lead with sub-agent tools; typed chat; asks (study records, plans…).
    expect(routeJob({ kind: "chat", agent: "antigravity" }, { dialogue: true }, undefined, false).tier).toBe("background");
    expect(routeJob({ kind: "chat", agent: "claude" }, { dialogue: true }, undefined, true).tier).toBe("background");
    expect(routeJob({ kind: "chat", agent: "claude" }, {}, undefined, false).tier).toBe("background");
    expect(routeJob({ kind: "ask", agent: "claude" }, { dialogue: true }, undefined, false).tier).toBe("background");
    expect(routeJob({ kind: "chat", agent: "claude" }, { dialogue: true }, false, false).tier).toBe("background");
  });

  it("tells the model where the handwriting is when the student points at it", () => {
    expect(inkNote("why reflexive", false, false)).toBeUndefined();
    expect(inkNote("look at what I wrote", true, false)).toBeUndefined();
    expect(inkNote("look at what I wrote", false, true)).toMatch(/hasn't changed since the last picture/);
    expect(inkNote("check my working", false, false)).toMatch(/No picture/);
  });
});

describe("a Tier 1 turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "padsync-live-"));
  writeFileSync(join(dir, "ink.png"), Buffer.from("png-bytes"));
  const base = {
    route: "claude-pool" as const, job: { notebookId: "nb", sectionId: "s1", history: [{ question: "earlier", output: "before" }] },
    files: [{ path: "notebook.md", mime: "text/markdown" as const, text: page.text }, { path: "ink.png", mime: "image/png" as const }],
    dir, env: {}, codexCwd: dir, onText: () => {}, model: "claude-opus-5-5", effort: "low",
  };
  const fakePool = (over: Partial<VoicePool> = {}) => {
    const calls: { warm: unknown[]; turn: unknown[]; order: string[] } = { warm: [], turn: [], order: [] };
    const pool = {
      warm: async (t: unknown) => { calls.warm.push(t); calls.order.push("warm"); },
      turn: async (t: unknown) => { calls.turn.push(t); calls.order.push("turn"); return { status: "done", output: "Spoken reply.", started: false, sawImage: true }; },
      sawImage: () => false,
      ...over,
    } as unknown as VoicePool;
    return { pool, calls };
  };

  it("warms the worker while the words are still being transcribed, then sends the turn with the image", async () => {
    const { pool, calls } = fakePool();
    let heard!: (s: string) => void;
    const said = new Promise<string>((r) => (heard = r));
    const run = runLiveVoice({ pool, codex: () => null }, { ...base, said, visual: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.order).toEqual(["warm"]);
    heard("look at this");
    expect(await run).toEqual({ status: "done", output: "Spoken reply." });
    const t = calls.turn[0] as { prefix: string; tail: string; images: { mime: string }[]; seed: unknown[]; model: string; effort: string };
    expect(t.images).toEqual([{ mime: "image/png", base64: Buffer.from("png-bytes").toString("base64") }]);
    expect(t.seed).toEqual([{ said: "earlier", reply: "before" }]);
    expect([t.model, t.effort]).toEqual(["claude-opus-5-5", "low"]);
    expect(t.tail).toContain("Decide for this turn");
    expect(t.tail.endsWith("What I just said:\nlook at this")).toBe(true);
    expect((calls.warm[0] as { prefix: string }).prefix).toBe(t.prefix);
  });

  it("runs on the chat's own model (not a fixed fast one) unless config overrides it, and keys the worker by it", async () => {
    const { pool, calls } = fakePool();
    await runLiveVoice({ pool, codex: () => null }, { ...base, said: "hi" });
    await runLiveVoice({ pool, codex: () => null }, { ...base, said: "hi", model: "claude-sonnet-5-5" });
    await runLiveVoice({ pool, codex: () => null }, { ...base, said: "hi", config: { claudeModel: "haiku" } });
    const turns = calls.turn as { key: string; model?: string }[];
    expect(turns.map((t) => t.model)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "haiku"]);
    expect(new Set(turns.map((t) => t.key)).size).toBe(3);
  });

  it("falls back to one-shot when the worker fails before saying anything, or there's no pool", async () => {
    const { pool } = fakePool({ turn: async () => ({ status: "error", output: "", error: "spawn claude ENOENT", started: true, sawImage: false }) } as Partial<VoicePool>);
    expect(await runLiveVoice({ pool, codex: () => null }, { ...base, said: "hi" })).toBeNull();
    expect(await runLiveVoice({ pool: null, codex: () => null }, { ...base, said: "hi" })).toBeNull();
    expect(await runLiveVoice({ pool: null, codex: () => null }, { ...base, route: "codex-app", said: "hi" })).toBeNull();
  });

  it("reports a failed transcription as the turn's error", async () => {
    const { pool } = fakePool();
    expect(await runLiveVoice({ pool, codex: () => null }, { ...base, said: Promise.reject(new Error("No speech was heard")) })).toEqual({ status: "error", output: "", error: "No speech was heard" });
  });

  it("moves to a Codex login with room when Claude's plan is used up, or says why", async () => {
    const quota = async () => { throw new VoiceQuotaError("claude", 0.4); };
    const { pool } = fakePool({ turn: quota } as Partial<VoicePool>);
    const codex = { available: true, turn: async (t: { tail: string; images: string[] }) => ({ status: "done", output: `codex: ${t.tail.split("\n").pop()} ${t.images.length}`, started: true }) } as unknown as CodexAppClient;
    expect(await runLiveVoice({ pool, codex: () => null, secondary: () => ({ account: "codex_personal", client: codex }) }, { ...base, said: "hi" })).toEqual({ status: "done", output: "codex: hi 1" });
    const none = await runLiveVoice({ pool, codex: () => null, secondary: () => null }, { ...base, said: "hi" });
    expect(none).toMatchObject({ status: "error" });
    expect(none!.error).toMatch(/0\.4% of its plan left/);
  });
});

describe("spoken reply and optional reading reference", () => {
  it("keeps the reference out of playback at every stream boundary", () => {
    const spoken = "Look at the second row.";
    const output = spoken + "\n---\n## Example\n\n$x=2$\n---\nCheck.";
    for (let end = spoken.length; end <= output.length; end++) {
      expect(dialoguePartsOf(output.slice(0, end), true).spoken.trim()).toBe(spoken);
    }
    expect(dialoguePartsOf(output, true).reference).toBe("## Example\n\n$x=2$\n---\nCheck.");
    expect(dialoguePartsOf(output, false)).toEqual({ spoken: output, reference: null });
    expect(dialoguePartsOf(spoken, true)).toEqual({ spoken, reference: null });
  });

  it("lets the tutor decide each turn while keeping legacy clients voice only", () => {
    const speech = dialogueParts("why", []);
    const dual = dialogueParts("why", [], { visual: true });
    expect(dual.prefix).toBe(speech.prefix);
    expect(speech.tail).toContain("voice only");
    expect(dual.tail).toContain("Decide for this turn");
    expect(dual.tail).toContain("voice only for Feynman practice");
    expect(dual.tail).toContain("no separator");
    expect(dual.tail).toContain("Add a reference only when seeing something adds value");
    const options = cleanOptions("codex", { dialogue: true, dialogueVisual: true });
    expect(buildBundlePrompt("why", { dir: "/tmp/example", files: [] }, "codex", options)).toContain("exactly ---");
  });
});
