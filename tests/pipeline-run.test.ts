// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunStep } from "@/lib/run-steps";

// The Sources page's live view of a run's AI steps (src/components/sources/PipelineRun.tsx, plan 1.0).

vi.mock("@/lib/task-models", () => ({ useModelCatalog: () => ({ accounts: [], fallback: false, disabled: {} }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const step = (id: string, o: Partial<RunStep>): RunStep => ({ id, title: `step ${id}`, agent: "claude", account: "claude", model: "opus", status: "done", createdAt: Number(id.replace(/\D/g, "")), startedAt: 1000, endedAt: 4000, ...o });

let host: HTMLDivElement;
let root: Root;
let served: RunStep[][];
let asked: string[];

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  asked = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    const steps = served.shift() ?? [];
    return new Response(JSON.stringify({ steps, at: 100 + asked.length }));
  }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("a run's steps", () => {
  it("groups the steps by stage, opens the working one, and shows a step's kept, output, thinking and inputs", async () => {
    const { PipelineRun } = await import("@/components/sources/PipelineRun");
    served = [[
      step("a1", { phase: "breakdown", title: "Pick passages from L09.pdf", outcome: "**Kept** 4 units", output: "units: 4\n\n```json\n{}\n```", inputs: [{ name: "source.txt", chars: 1200 }] }),
      step("a2", { phase: "check", title: "Week 5: check 6 claims", status: "running", endedAt: undefined, thinking: "Looking at claim 3\nIt says for all n", progress: "" }),
      step("a2t1", { title: "Second opinion", status: "running", endedAt: undefined }),
    ]];
    await act(async () => root.render(createElement(PipelineRun, { jobId: "job1", live: false })));
    await act(async () => {});
    expect(asked).toEqual(["/api/jobs/job1/steps?since=0"]);
    expect(host.textContent).toContain("2 AI steps · 1 working");
    const stages = [...host.querySelectorAll("[data-stage]")].map((s) => s.getAttribute("data-stage"));
    expect(stages).toEqual(["breakdown", "check"]);
    // The working stage is open, its sub-agent nested in its step; the finished one folded with its outcome.
    const check = host.querySelector('[data-stage="check"]')!;
    expect(check.querySelector('[data-step="a2"]')).not.toBeNull();
    expect(host.querySelector('[data-stage="breakdown"] [data-step]')).toBeNull();
    expect(check.textContent).toContain("It says for all n");
    expect(check.textContent).toContain("consulted 1");
    // Open the finished stage and its step: Kept first, then the other tabs.
    await act(async () => (host.querySelector('[data-stage="breakdown"] button') as HTMLButtonElement).click());
    await act(async () => (host.querySelector('[data-step="a1"] button') as HTMLButtonElement).click());
    const tabs = [...host.querySelectorAll('[data-step="a1"] [role="tab"]')].map((t) => t.textContent);
    expect(tabs).toEqual(["Kept", "It wrote", "Given"]);
    expect(host.querySelector('[data-step="a1"]')!.innerHTML).toContain("<strong>Kept</strong> 4 units");
    await act(async () => ([...host.querySelectorAll('[data-step="a1"] [role="tab"]')].find((t) => t.textContent === "Given") as HTMLButtonElement).click());
    expect(host.querySelector('[data-step="a1"]')!.textContent).toContain("1,200 chars");
    // A step's sub-agent appears as a card inside it.
    await act(async () => (check.querySelector('[data-step="a2"] button') as HTMLButtonElement).click());
    expect(check.querySelector('[data-subtask="a2t1"]')).not.toBeNull();
  });

  it("asks only for what changed while the run is live", async () => {
    vi.useFakeTimers();
    const { PipelineRun } = await import("@/components/sources/PipelineRun");
    served = [[step("a1", { phase: "write", status: "running", endedAt: undefined, progress: "Writing C5.1" })], [step("a1", { phase: "write", status: "done", outcome: "**Passed**" })]];
    await act(async () => root.render(createElement(PipelineRun, { jobId: "job2", live: true })));
    await act(async () => {});
    expect(host.textContent).toContain("Writing C5.1");
    await act(async () => vi.advanceTimersByTime(1100));
    await act(async () => {});
    expect(asked).toEqual(["/api/jobs/job2/steps?since=0", "/api/jobs/job2/steps?since=101"]);
    // Done: the stage counts it and folds away, its outcome a line under the step when opened.
    expect(host.querySelector('[data-stage="write"]')!.textContent).toContain("1/1");
    expect(host.textContent).not.toContain("working");
  });
});
