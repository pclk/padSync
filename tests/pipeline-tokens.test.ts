import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { pipelineMeter, pipelineTokens } from "../bridge/pipeline-tokens";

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
