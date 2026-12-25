// Keep unattended course experiments bounded. Parallel phases queue here so
// the next invocation sees the preceding one's final provider usage.
import type { AgentTask } from "../bridge/pipeline.ts";
import { reachedLimit, type PipelineUsage } from "../bridge/pipeline-tokens.ts";

export function limitEvaluation(
  task: AgentTask,
  usage: () => PipelineUsage,
  calls: number,
  tokens: number,
  hint?: string,
): AgentTask {
  if (![calls, tokens].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new Error("Set positive evaluation call and token limits.");
  let tail = Promise.resolve();
  return async (input) => {
    const previous = tail;
    let unlock!: () => void;
    tail = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    await previous;
    try {
      const u = usage();
      if (u.calls !== u.reported) throw new Error("Stopped because the last model call did not report usage.");
      const hit = reachedLimit(u, calls, tokens);
      if (hit) throw new Error("Stopped at the evaluation " + hit + " limit.");
      return await task(
        hint && input.phase === "write" ? { ...input, prompt: (dir) => input.prompt(dir) + "\n" + hint } : input,
      );
    } finally {
      unlock();
    }
  };
}
