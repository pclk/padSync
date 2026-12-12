import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SubagentCards, subtaskModel, subtaskState } from "@/components/chat/Subagents";
import { SubagentSettings } from "@/components/SubagentSettings";
import type { CatalogAccount, Subtask } from "@/lib/chat-types";

// The sub-agents a lead consulted, as cards under its reply, and the setting for them (docs/developer/09-chat-and-voice.md).

const accounts: CatalogAccount[] = [
  { id: "codex_personal", agent: "codex", label: "Codex", models: [{ id: "gpt-6.2", label: "GPT-6.2", efforts: ["low", "medium", "high"] }] },
  { id: "claude_work", agent: "claude", label: "Claude (work)", models: [{ id: "opus", label: "Opus", efforts: ["low", "high"] }] },
];
const sub = (o: Partial<Subtask> = {}): Subtask => ({ id: "t1", title: "Check the proof", agent: "codex", account: "codex_personal", model: "gpt-6.2", effort: "high", status: "running", createdAt: 0, startedAt: 1000, ...o });

describe("sub-agent cards", () => {
  it("name the model from the catalog and say what it's doing", () => {
    expect(subtaskModel(sub(), accounts)).toBe("Codex · GPT-6.2");
    expect(subtaskModel(sub({ account: "gone", model: "m" }), accounts)).toBe("gone · m");
    expect(subtaskState(sub(), 81_000)).toBe("working · 1m 20s");
    expect(subtaskState(sub({ status: "done", endedAt: 43_000 }))).toBe("done in 42s");
    expect(subtaskState(sub({ cancelRequested: true }))).toBe("stopping…");
    expect(subtaskState(sub({ status: "queued" }))).toBe("waiting for a free slot");
  });

  it("offer stop only while one works, and open a finished one to its answer", () => {
    const html = renderToStaticMarkup(createElement(SubagentCards, { jobId: "j", accounts, subtasks: [sub({ progress: "step 2" }), sub({ id: "t2", status: "done", output: "**Holds**", background: true })] }));
    expect(html).toContain("Asking another model…");
    expect(html.match(/aria-label="Stop /g)).toHaveLength(1);
    expect(html).toContain("step 2");
    expect(html).toContain("answers in a new message");
    expect(html).not.toContain("<strong>Holds</strong>");
  });
});

describe("sub-agent setting", () => {
  it("allows personal logins' models by default, leaving work logins off", () => {
    const html = renderToStaticMarkup(createElement(SubagentSettings, { accounts, real: true, disabled: {} }));
    expect(html).toMatch(/aria-label="Codex GPT-6.2 as a sub-agent" checked=""/);
    expect(html).not.toMatch(/aria-label="Claude \(work\) Opus as a sub-agent" checked=""/);
    expect(html).toContain("work login, off unless you turn it on");
  });
});
