// Keep unattended course experiments bounded. Parallel phases queue here so
// the next invocation sees the preceding one's final provider usage.
import type { AgentTask } from "../bridge/pipeline.ts";
import { reachedLimit, type PipelineUsage } from "../bridge/pipeline-tokens.ts";

type Job = Parameters<AgentTask>[0];
/** `withFiles` asks again after a direct reply that couldn't be read. It is a model call like any other. */
export type EvalTask = (input: Job, withFiles?: boolean) => Promise<unknown>;

/** With 0 calls or tokens left, work that needs no model still runs and every model call is refused.
 * The pipeline shows bare sources in place of a refused call, so `refused` hears of each one.
 * `change` is what a trial does to the writer's prompt: a line to add, or a function for any other change. */
export function limitEvaluation(
  task: EvalTask,
  usage: () => PipelineUsage,
  calls: number,
  tokens: number,
  change?: string | ((prompt: string) => string),
  refused?: (input: Job, reason: string) => void,
): EvalTask {
  if (![calls, tokens].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw new Error("Set evaluation call and token limits (0 allows no model calls).");
  const asked = typeof change === "string" ? (prompt: string) => prompt + "\n" + change : change;
  let tail = Promise.resolve();
  return async (input, withFiles) => {
    const previous = tail;
    let unlock!: () => void;
    tail = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    await previous;
    try {
      const stop = (reason: string) => {
        refused?.(input, reason);
        return new Error("Stopped " + reason + ".");
      };
      const u = usage();
      if (u.calls !== u.reported) throw stop("because the last model call did not report usage");
      const hit = !calls ? "model call" : !tokens ? "token" : reachedLimit(u, calls, tokens);
      if (hit) throw stop("at the evaluation " + hit + " limit");
      return await task(
        asked && input.phase === "write" ? { ...input, prompt: (dir) => asked(input.prompt(dir)) } : input,
        withFiles,
      );
    } finally {
      unlock();
    }
  };
}
