import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { liveRoute, providerFailure, providerRefusal, ProviderUnavailable, RetryWithFiles, UnreadableAnswer, pipelineChoices, quotaError, QuotaRejected, resumablePipeline, type Choice } from "../bridge/pipeline-fallback";
import { taskSettings } from "@/lib/course-models";
import { pipelineMeter } from "../bridge/pipeline-tokens";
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

it("tries a task fallback before the ordered pipeline backups, without duplicating the base", () => {
  const first = { model: "codex:codex_work:first", effort: "high" };
  const second = { model: "codex:codex_work:second" };
  const settings = taskSettings({
    base: { model: "claude:claude:opus" }, escalate: true, fallbacks: [first, second],
    roles: { maths: { ...first, fallback: "claude:claude:opus" } },
  });
  const route = liveRoute(primary, choices, "auto", true, null, accounts, {}, settings);
  expect(route.byRole?.maths?.map(c => c.options.model)).toEqual(["first", "opus", "second"]);
  expect(route.byRole?.reader?.map(c => c.options.model)).toEqual(["opus", "first", "second"]);
  expect(route.byRole?.reader?.[1]).toMatchObject({ fallback: true, options: { account: "codex_work", effort: "high" } });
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

it("persists a rejection and usage before the provider can answer the reset lookup", async () => {
  const stop = new AbortController();
  const meter = pipelineMeter();
  const restored = pipelineMeter();
  const retry = vi.fn(async (choice: Choice) => choice.options.model);
  let selected: unknown;
  const run = await resumablePipeline({
    ...setup(), meter, signal: stop.signal,
    attempt: async () => {
      meter.begin("claude", "maths");
      throw new QuotaRejected();
    },
    resetAt: async () => {
      stop.abort();
      const next = await resumablePipeline({ ...setup(), meter: restored, attempt: retry });
      selected = await next.agent(task);
      return undefined;
    },
  });
  await expect(run.agent(task)).rejects.toThrow();
  expect(restored.result().calls).toBe(1);
  expect(selected).toBe("first");
  expect(retry).toHaveBeenCalledExactlyOnceWith(choices[1], task);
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

it("honours exact logins, efforts and colon-bearing models and never substitutes a disabled choice", () => {
  const catalog = [...accounts, { ...accounts[1], id: "codex_home", models: [{ id: "first:v1", label: "v1", efforts: ["high"] }] }];
  const primaryId = "codex:codex_home:first:v1";
  const settings = { primary: primaryId, effort: "high", mechanical: "claude:claude:opus", fallbacks: ["codex:codex_work:first"] };
  const route = liveRoute(primary, choices, "auto", false, settings, catalog);
  expect(route.choices).toMatchObject([
    { agent: "codex", options: { model: "first:v1", account: "codex_home", effort: "high" } },
    { agent: "codex", options: { model: "first", account: "codex_work" } },
  ]);
  expect(route.mechanicalChoices).toMatchObject([primary]);
  for (const patch of [{ effort: "low" }, { mechanical: "claude:other:opus" }, { fallbacks: ["codex:codex_work:missing"] }]) {
    expect(liveRoute(primary, choices, "auto", false, { ...settings, ...patch }, catalog).error).toBeTruthy();
  }
  expect(liveRoute(primary, choices, "auto", false, settings, catalog, { codex_home: ["first:v1"] }).error).toBeTruthy();
  expect(liveRoute(primary, choices, "auto", false, null, catalog).choices).toEqual(choices);
});

it("never spends on an invalid route or text-only image request while waiting for a replacement", async () => {
  const attempt = vi.fn(async () => "done");
  let edit = 0;
  const { agent } = await resumablePipeline({
    ...setup(), pollMs: 1, signal: AbortSignal.timeout(3000), attempt,
    route: async () => edit === 0 ? { choices, error: "Unavailable" } :
      edit === 1 ? { choices: [{ agent: "antigravity", options: {} }] } : { choices: [choices[2]] },
    report: s => { if (s.reason) edit++; },
  });
  expect(await agent({ ...task, images: ["page.png"] })).toBe("done");
  expect(edit).toBe(2);
  expect(attempt).toHaveBeenCalledExactlyOnceWith(choices[2], expect.objectContaining({ label: task.label }));
});

it("consumes each retry once and remembers a second rejection across bridge restarts", async () => {
  let token = "first";
  const attempt = vi.fn().mockRejectedValueOnce(new ProviderUnavailable("Sign in")).mockResolvedValue("done");
  const stop = new AbortController();
  const opts = { ...setup(), attempt, pollMs: 1, route: async () => ({ choices: [primary], retryToken: token }) };
  const initial = await resumablePipeline({ ...opts, signal: stop.signal, report(s) { if (s.reason) stop.abort(); } });
  await expect(initial.agent(task)).rejects.toThrow();
  let waited = false;
  const restart = await resumablePipeline({ ...opts, signal: AbortSignal.timeout(3000), report(s) {
    if (!s.reason) return;
    expect(attempt).toHaveBeenCalledTimes(1);
    waited = true;
    token = "second";
  } });
  expect(await restart.agent(task)).toBe("done");
  expect(waited).toBe(true);
  expect(attempt).toHaveBeenCalledTimes(2);
});

it("tries a transport outage once before parking until the user switches logins", async () => {
  let pool = [primary as Choice];
  const attempt = vi.fn(async (c: Choice) => {
    if (c === primary) throw new ProviderUnavailable("Offline", 5);
    return "done";
  });
  const { agent } = await resumablePipeline({ ...setup(), signal: AbortSignal.timeout(3000), pollMs: 1,
    route: async () => ({ choices: pool }), attempt, report(s) { if (s.reason === "Offline") pool = [choices[1]]; } });
  expect(await agent(task)).toBe("done");
  expect(attempt.mock.calls.map(([c]) => c)).toEqual([primary, primary, choices[1]]);
});

it("distinguishes provider rejections from source text, page numbers and bad output", () => {
  expect(providerFailure("API Error: 401")).toBeInstanceOf(ProviderUnavailable);
  expect(providerFailure("HTTP 503")).toMatchObject({ retryMs: 60_000 });
  expect(providerRefusal("Your usage limit has been reached")).toBeInstanceOf(QuotaRejected);
  expect(providerRefusal("Credit balance is too low")).toBeInstanceOf(QuotaRejected);
  expect(providerRefusal("Not logged in")).toBeInstanceOf(ProviderUnavailable);
  expect(providerRefusal('{"text":"API Error: 401 and 429"}')).toBeUndefined();
  for (const line of ["page 401", "unexpected token at position 429", "file 403", "context limit exceeded", "bad JSON"])
    expect(providerFailure(line)).toBeUndefined();
});

it("tests a previously blocked login with a single call before releasing parallel workers", async () => {
  let attempts = 0;
  let token: string | undefined;
  const { agent } = await resumablePipeline({
    ...setup(), pollMs: 1, signal: AbortSignal.timeout(3000),
    route: async () => ({ choices: [primary], retryToken: token }),
    report(s) { if (s.reason) token = "retry"; },
    attempt: async () => {
      if (++attempts === 1) throw new QuotaRejected("Rate limited");
      if (attempts === 2) {
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(attempts).toBe(2);
      }
      return "ok";
    },
  });
  const first = agent(task);
  await vi.waitFor(() => expect(token).toBe("retry"), { interval: 1 });
  const other = agent({ ...task, label: "Parallel batch" });
  expect(await Promise.all([first, other])).toEqual(["ok", "ok"]);
  expect(attempts).toBe(3);
});

it("rechecks routing and retries broken inline JSON only once, then checkpoints the file result", async () => {
  const calls: boolean[] = [];
  const route = vi.fn(async () => ({ choices }));
  const { agent } = await resumablePipeline({ ...setup(), route, attempt: async (_, t, fileMode) => {
    calls.push(!!fileMode);
    if (!fileMode || t.label === "invalid") throw new RetryWithFiles("malformed");
    return { units: [] };
  } });
  await agent(task);
  await agent(task);
  expect(calls).toEqual([false, true]);
  expect(route).toHaveBeenCalledTimes(2);
  await expect(agent({ ...task, label: "invalid" })).rejects.toThrow("malformed");
  expect(calls).toEqual([false, true, false, true]);
});

it("asks once more for an answer it couldn't read", async () => {
  let calls = 0;
  const { agent } = await resumablePipeline({ ...setup(), attempt: async (_, t) => {
    if (++calls === 1 || t.label === "always") throw new UnreadableAnswer("composed.json isn't valid JSON");
    return "ok";
  } });
  expect(await agent(task)).toBe("ok");
  expect(calls).toBe(2);
  await expect(agent({ ...task, label: "always" })).rejects.toThrow("isn't valid JSON");
  expect(calls).toBe(4);
});

it("gives pictures to check to the planner when the reviewer can't open them, and to the writer after that", async () => {
  const role = (agent: Choice["agent"], model: string): Choice => ({ agent, options: { model } });
  const reviewer = role("antigravity", "neon"), planner = role("codex", "astra"), writer = role("claude", "opus");
  const used: string[] = [];
  const run = async (byRole: NonNullable<Awaited<ReturnType<typeof liveRoute>>["byRole"]>, images?: string[]) => {
    const { agent } = await resumablePipeline({ ...setup(), route: async () => ({ choices, byRole }),
      attempt: async c => { used.push(c.options.model!); return { reject: [] }; } });
    return agent({ ...task, phase: "check", label: JSON.stringify(byRole), ...(images ? { images } : {}) });
  };
  await run({ reviewer: [reviewer], planner: [planner], writer: [writer] });
  await run({ reviewer: [reviewer], planner: [planner], writer: [writer] }, ["page.jpg"]);
  await run({ reviewer: [reviewer], planner: [reviewer], writer: [writer] }, ["page.jpg"]);
  expect(used).toEqual(["neon", "astra", "opus"]);
  await expect(run({ reviewer: [reviewer], writer: [reviewer] }, ["page.jpg"])).rejects.toThrow("image-capable reviewer");
});

it("backs off across parallel files after a rejection and restores throughput on a healthy login", async () => {
  const source = { id: "id", name: "source" };
  const outstanding: number[] = [];
  let inflight = 0;
  const { agent } = await resumablePipeline({ ...setup(), pollMs: 1, signal: AbortSignal.timeout(3000),
    attempt: async choice => {
      if (choice === primary) throw new QuotaRejected("Usage limit");
      outstanding.push(++inflight);
      await new Promise(resolve => setTimeout(resolve, 20));
      inflight--;
      return "ok";
    } });
  await Promise.all([1, 2, 3, 4].map(n => agent({ ...task, label: "File " + n, source })));
  expect(outstanding.slice(0, 2)).toEqual([1, 1]);
  expect(Math.max(...outstanding)).toBeGreaterThan(1);
});

it("selects the five role models and preserves their efforts, including escalation and explicit fallback", async () => {
  const catalog: CatalogAccount[] = [
    { agent:"codex", id:"codex_work", label:"Work", models:["gpt-6.3-astra","gpt-6.2-sol"].map(id=>({ id,label:id,efforts:["low","medium","high"] })) },
    { agent:"claude", id:"claude", label:"Claude", models:[{id:"claude-opus-5-5",label:"Opus",efforts:["high","medium"]}] },
    { agent:"antigravity", id:"antigravity_personal", label:"AG", models:[{id:"gemini-4-neon",label:"Neon",efforts:["medium"]}] },
  ];
  const defaults = liveRoute(primary, choices, "auto", true, null, catalog, {}, {});
  const seen:string[] = [];
  const {agent} = await resumablePipeline({...setup(), ...defaults, attempt:async choice => {
    seen.push([choice.options.model,choice.options.effort].join(" "));
    return {};
  }});
  for (const phase of ["plan","assign","breakdown","maths","summary","check","coverage"] as const)
    await agent({...task, phase});
  await agent({...task,phase:"maths",escalate:true});
  expect(seen).toEqual(["gpt-6.3-astra high", "gpt-6.2-sol low", "gpt-6.2-sol low","gpt-6.3-astra medium",
    "claude-opus-5-5 high","gemini-4-neon medium","gpt-6.3-astra high","gpt-6.3-astra high"]);
  const disabled = {codex_work:["gpt-6.2-sol"]};
  const unavailable = liveRoute(primary,choices,"auto",false,null,catalog,disabled,{});
  expect(unavailable.byRole?.reader).toEqual([]);
  expect(unavailable.unavailable?.reader).toContain("unavailable");
  const replaced = liveRoute(primary,choices,"auto",false,null,catalog,disabled,{
    reader:{fallback:"claude:claude:claude-opus-5-5",fallbackEffort:"medium"},
    maths:{model:"antigravity:antigravity_personal:gemini-4-neon"},
  });
  expect(replaced.byRole?.reader).toMatchObject([{options:{model:"claude-opus-5-5",effort:"medium"}}]);
  expect(replaced.byRole?.maths).toEqual([]);
});

it("treats a non-renewable login as a recoverable provider failure", () => {
  const message="Failed to authenticate: this login reached its time limit and cannot be renewed.";
  expect(providerFailure(message)).toBeInstanceOf(ProviderUnavailable);
  expect(providerRefusal(message)).toBeInstanceOf(ProviderUnavailable);
});

it("protects a plan reserve before spending a call and reevaluates it on the next task",async()=>{
  let full=true;
  const attempt=vi.fn(async(c:Choice)=>c.options.model);
  const run=await resumablePipeline({...setup(),reserveUntil:c=>full&&c===primary?Date.now()+100000:0,attempt});
  expect(await run.agent(task)).toBe("first");
  full=false;
  expect(await run.agent({...task,label:"Next"})).toBe("opus");
  expect(attempt).toHaveBeenCalledTimes(2);
});

it("uses the last live reset for this family and skips unknown or expired readings",async()=>{
  const {reserveUntil}=await import("../bridge/usage-windows");
  const window=(id:string,usedPercent:number,resetsAt?:number)=>({id,label:id,usedPercent,resetsAt});
  const reading={windows:[window("week",95,40),window("day",90,80),window("week_opus",98,90),window("old",100,9),window("unknown",99)]};
  expect(reserveUntil(reading,10,"sonnet",10)).toBe(80);
  expect(reserveUntil(reading,10,"opus",10)).toBe(90);
  expect(reserveUntil(reading,0,"opus",10)).toBe(0);
  expect(reserveUntil(undefined,10,"opus",10)).toBe(0);
});
