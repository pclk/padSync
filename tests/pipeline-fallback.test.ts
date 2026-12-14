import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pipelineChoices, quotaError, QuotaRejected, resumablePipeline, type Choice } from "../bridge/pipeline-fallback";
import { editFallbacks } from "@/lib/course-processing";
import type { CatalogAccount } from "@/lib/chat-types";

const primary = { agent: "claude", options: { model: "opus" } } as const;
const accounts: CatalogAccount[] = [
  { id: "claude", agent: "claude", label: "Claude", models: [{ id: "opus", label: "Opus", efforts: ["high"] }] },
  { id: "codex_work", agent: "codex", label: "Work", models: ["first", "second"].map(id => ({ id, label: id, efforts: ["high"] })) },
];
const choices: Choice[] = [primary, ...["first", "second"].map(model => ({
  agent: "codex" as const, options: { account: "codex_work", model, effort: "high" },
}))];
const task = { files: { "source.txt": "input" }, prompt: (dir: string) => "write to " + dir, outFile: "answers.json", label: "Week 1" };
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "padsync-retry-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
const setup = () => ({ choices, directory, signal: new AbortController().signal, progress: vi.fn(), resetAt: async () => undefined });

it("keeps the chosen order and exact login, rejects duplicates and skips disabled or absent models", () => {
  const add = (model: string) => ({ action: "add" as const, model, account: "codex_work" });
  let list = editFallbacks([], primary, add("second"), accounts);
  list = editFallbacks(list, primary, add("first"), accounts);
  list = editFallbacks(list, primary, add("first"), accounts);
  list = editFallbacks(list, primary, { action: "up", index: 1 }, accounts);
  list = editFallbacks(list, primary, { action: "effort", index: 0, effort: "high" }, accounts);
  expect(list.map(c => c.options.model)).toEqual(["first", "second"]);
  expect(pipelineChoices(primary, [...list, primary, { agent: "codex", options: { account: "unknown", model: "first" } }],
    accounts, { codex_work: ["second"] })).toMatchObject(choices.slice(0, 2));
  expect(editFallbacks(list, primary, { action: "remove", index: 0 }, accounts)).toEqual([list[1]]);
});

it("retries only the interrupted step, remembers limits and restores completed work on reclaim", async () => {
  const calls: string[] = [];
  const options = { ...setup(), attempt: async (choice: Choice, step: { label: string }) => {
    calls.push(choice.options.model + "/" + step.label);
    if (step.label === "Week 2" && choice !== choices[2]) throw new QuotaRejected("usage limit");
    return { text: step.label };
  } };
  const run = await resumablePipeline(options);
  await run.agent(task);
  const second = { ...task, label: "Week 2" };
  expect(await run.agent(second)).toEqual({ text: "Week 2" });
  const reclaimed = await resumablePipeline(options);
  await reclaimed.agent(task);
  await reclaimed.agent(second);
  await reclaimed.agent({ ...task, files: { "source.txt": "changed" } });
  expect(calls).toEqual(["opus/Week 1", "opus/Week 2", "first/Week 2", "second/Week 2", "second/Week 1"]);
  await reclaimed.clear();
});

it("waits until a reset and resumes the same step without restarting the run", async () => {
  const opts = setup();
  const attempt = vi.fn().mockRejectedValueOnce(new QuotaRejected()).mockResolvedValue("done");
  const run = await resumablePipeline({ ...opts, choices: [primary], attempt, resetAt: async () => Date.now() + 60 });
  expect(await run.agent(task)).toBe("done");
  expect(opts.progress).toHaveBeenCalledWith(expect.stringMatching(/^Usage paused/));
  expect(opts.progress).toHaveBeenCalledWith(expect.stringMatching(/^Usage resumed/));
  expect(attempt).toHaveBeenCalledTimes(2);
});

it("remains cancellable when every eligible model is blocked", async () => {
  const controller = new AbortController();
  const attempt = vi.fn().mockRejectedValue(new QuotaRejected());
  const run = await resumablePipeline({ ...setup(), signal: controller.signal, attempt,
    progress(line) { if (line.startsWith("Usage paused")) controller.abort(); } });
  await expect(run.agent(task)).rejects.toThrow();
  expect(attempt).toHaveBeenCalledTimes(3);
});

it("propagates ordinary failures without spending fallback quota", async () => {
  for (const error of ["You've hit your limit · resets 4pm", "usage_limit_reached", "HTTP 429", "Rate limit exceeded", "Quota exhausted"]) {
    expect(quotaError(error)).toBe(true);
  }
  for (const error of ["context length exceeded", "timeout", "invalid JSON", "account missing", "file size limit exceeded"]) expect(quotaError(error)).toBe(false);
  const attempt = vi.fn().mockRejectedValue(new Error("bad JSON"));
  const run = await resumablePipeline({ ...setup(), attempt });
  await expect(run.agent(task)).rejects.toThrow("bad JSON");
  expect(attempt).toHaveBeenCalledTimes(1);
});

it("can route checks to another configured model without changing the writer", async () => {
  const calls: string[] = [];
  const {agent} = await resumablePipeline({...setup(),separateReview:true,attempt:async choice => {
    calls.push(choice.options.model!);
    return {};
  }});
  await agent({...task,phase:"write"});
  await agent({...task,phase:"check"});
  expect(calls).toEqual(["opus","first"]);
});

it("routes maths and breakdown to mechanicalChoices and falls back to primary on quota", async () => {
  const calls: string[] = [];
  let hitQuota = false;
  const { agent } = await resumablePipeline({
    ...setup(),
    mechanicalChoices: [{ agent: "claude", options: { model: "sonnet", effort: "low" } }],
    attempt: async (choice, t) => {
      calls.push(`${t.phase}:${choice.options.model}`);
      if (t.phase === "breakdown" && choice.options.model === "sonnet" && !hitQuota) {
        hitQuota = true;
        throw new QuotaRejected("usage_limit_reached");
      }
      return {};
    },
  });
  await agent({ ...task, label: "m", phase: "maths" });
  await agent({ ...task, label: "w", phase: "write" });
  await agent({ ...task, label: "b", phase: "breakdown" });
  expect(calls).toEqual(["maths:sonnet", "write:opus", "breakdown:sonnet", "breakdown:opus"]);
});
