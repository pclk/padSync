import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { pipelineMeter, pipelineTokens, reachedLimit } from "../bridge/pipeline-tokens";

it("counts only the final usage once across concurrent Claude and Codex streams", () => {
  const meter = pipelineMeter();
  const claude = meter.begin("claude", "breakdown");
  const codex = meter.begin("codex", "write");
  for (const [name, capture] of [["codex-exec", codex], ["claude-stream", claude]] as const) {
    const lines = readFileSync("tests/fixtures/" + name + ".jsonl", "utf8").split("\n");
    lines.forEach(capture);
    lines.forEach(capture);
  }
  expect(meter.result()).toMatchObject({ calls: 2, reported: 2, input: 36823 + 19588, output: 9, reasoning: 0,
    phases: { breakdown: { input: 36823, output: 4 }, write: { input: 19588, output: 5 } } });
});

it("keeps cached input within input and leaves missing thinking unknown", () => {
  const meter = pipelineMeter();
  const usage = { input_tokens: 25, output_tokens: 14, cached_input_tokens: 10, reasoning_output_tokens: 7 };
  meter.begin("codex", "check")(JSON.stringify({ type: "turn.completed", usage }));
  meter.begin("claude", "check")(JSON.stringify({ type: "result", usage: { ...usage, cache_read_input_tokens: 9 } }));
  meter.begin("antigravity")("no report");
  expect(meter.result()).toMatchObject({ calls: 3, reported: 2, input: 59, output: 28, cached: 19 });
  expect(meter.result().reasoning).toBeUndefined();
  expect(meter.result().phases.check?.reasoning).toBeUndefined();
  expect(pipelineTokens("codex", '{"usage":')).toBeUndefined();
  expect(pipelineTokens("codex", JSON.stringify({ type: "turn.completed", usage: { ...usage, input_tokens: -1 } }))).toBeUndefined();
});

it("checks restored token and call budgets without counting cached and reasoning tokens twice", () => {
  const meter = pipelineMeter();
  meter.restore({ input: 800, output: 200, cached: 500, reasoning: 100, calls: 3, reported: 2, phases: {} });
  const used = meter.result();
  expect(reachedLimit(used, 4, 1001)).toBeUndefined();
  expect(reachedLimit(used, 0, 1000)).toBe("token");
  expect(reachedLimit(used, 3, 0)).toBe("model call");
  expect(reachedLimit(used, 0, 0)).toBeUndefined();
});

it("counts Neon's terminal usage once, with cached and thinking tokens already included", () => {
  const meter = pipelineMeter();
  const check = meter.begin("antigravity", "check");
  const usage = { input_tokens: 50, output_tokens: 9, total_tokens: 59, cache_read_tokens: 24, thinking_tokens: 6 };
  check(JSON.stringify({ event: "step_update", usage }));
  expect(meter.result().reported).toBe(0);
  for (let i = 0; i < 2; i++) check(JSON.stringify({ event: "result", result: { usage } }));
  expect(meter.result()).toMatchObject({ calls: 1, reported: 1, input: 50, output: 9, cached: 24, reasoning: 6 });
});

it("flags incompatible provider cache counts and measures concurrent stage durations once",()=>{
  let now=10;
  const meter=pipelineMeter(()=>now);
  const event=JSON.stringify({event:"result",result:{usage:{input_tokens:12,output_tokens:7,cache_read_tokens:25}}});
  const capture=meter.begin("antigravity","check");
  now+=1200;
  capture(event);
  capture(event);
  expect(meter.result()).toMatchObject({cacheAmbiguous:true,input:12,output:7,phaseMs:{check:1200}});
  expect(meter.result().cached).toBeUndefined();
});
