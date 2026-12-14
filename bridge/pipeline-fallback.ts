import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CatalogAccount } from "./catalog.ts";
import { cleanOptions, type Agent, type JobOptions } from "./lib.ts";
import type { pipelineMeter } from "./pipeline-tokens.ts";
import { MECHANICAL_MODEL_PHASES } from "./pipeline-opt.ts";
import type { AgentTask } from "./pipeline.ts";

export type Choice = { agent: Agent; options: JobOptions };
type Task = Parameters<AgentTask>[0];

export function login(c: Choice) { return c.options.account ?? c.agent; }
const key = (c: Choice) => JSON.stringify([c.agent, login(c), c.options.model]);
const name = (c: Choice) => [c.options.model ?? c.agent, login(c)].join(" · ");

// pipeline.json is user input. Resolve a fallback only to the exact enabled
// login and model picked in Sources. Never silently substitute a default login.
export function pipelineChoices(primary: Choice, raw: unknown, accounts: CatalogAccount[], disabled: Record<string, string[]> = {}) {
  const choices = [primary];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const id = entry?.options?.account ?? (entry?.agent === "claude" ? "claude" : undefined);
    const account = accounts.find(a => a.id === id && a.agent === entry?.agent);
    const model = account?.models.find(m => m.id === entry?.options?.model);
    if (!account || !model || disabled[account.id]?.includes(model.id)) continue;
    const effort = entry.options.effort;
    if (effort && !model.efforts.includes(effort)) continue;
    const options = cleanOptions(account.agent, { model: model.id, account: id === "claude" ? undefined : id, effort });
    if (!options.model || (options.account ?? account.agent) !== id) continue;
    const candidate = { agent: account.agent, options };
    if (!choices.some(c => key(c) === key(candidate))) choices.push(candidate);
  }
  return choices;
}

// Only classify a provider rejection, never the prompt, generated page text,
// a timeout, a context-length error or a generic transport failure.
export function quotaError(message: string) {
  return /\b(?:usage[_ -]limit(?:[_ -]reached)?|rate[_ -]limit(?:ed|[_ -]exceeded)?|too many requests|resource[_ ]exhausted|quota[_ -](?:has been )?(?:exceeded|exhausted)|exceeded (?:your |the )?(?:current )?quota|out of (?:extra )?(?:usage|credits)|(?:hit|reached|exceeded) (?:your |the )?(?:(?:claude|codex|weekly|session|plan|5.hour|daily|model) )*limit|429\b)/i.test(message);
}

export class QuotaRejected extends Error {}

interface Options {
  separateReview?: boolean;
  mechanicalChoices?: Choice[];
  choices: Choice[];
  signal: AbortSignal;
  progress: (line: string) => void;
  resetAt: (choice: Choice) => Promise<number | undefined>;
  attempt: (choice: Choice, task: Task) => Promise<unknown>;
  directory: string;
  meter?: ReturnType<typeof pipelineMeter>;
}

// Checkpoints are private to this job. Include the normalized prompt and all
// inputs so a reclaimed job never reuses output for a changed task.
function taskKey(task: Task) {
  const hash = createHash("sha256").update(JSON.stringify([task.label, task.phase, task.prompt("."), task.outFile, task.images, task.recipe]));
  for (const [path, bytes] of Object.entries(task.files)) {
    hash.update(JSON.stringify([path, Buffer.byteLength(bytes)])).update(bytes);
  }
  return hash.digest("hex");
}

export async function resumablePipeline(o: Options) {
  const dir = o.directory;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  async function save(file: string, data: unknown) {
    const tmp = join(dir, randomUUID());
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await rename(tmp, join(dir, file));
  }
  async function read(file: string) {
    try { return JSON.parse(await readFile(join(dir, file), "utf8")); }
    catch { return undefined; }
  }
  const state = await read("state.json");
  if (state?.usage) o.meter?.restore(state.usage);
  const blocked = new Map<string, number>(state?.limits ?? []);
  let saving = Promise.resolve();
  function persist() {
    saving = saving.then(() => save("state.json", { limits: [...blocked], usage: o.meter?.result() }));
    return saving;
  }
  let current: Choice | undefined = o.choices[0];
  let pausedUntil = 0;
  const agent: AgentTask = async task => {
    o.signal.throwIfAborted();
    const file = taskKey(task) + ".json";
    const checkpoint = await read(file);
    if (checkpoint) return checkpoint.result;
    const pool = task.phase && MECHANICAL_MODEL_PHASES.has(task.phase) && o.mechanicalChoices?.length
      ? [...o.mechanicalChoices, ...o.choices.filter(c => !o.mechanicalChoices!.some(m => key(m) === key(c)))]
      : o.choices;
    const eligible = pool.filter(c => !task.images?.length || c.agent !== "antigravity");
    // Verification can prefer the first configured fallback. Keep the primary
    // available when the reviewer is out of quota, retaining the same checks.
    if (o.separateReview && task.phase === "check" && eligible.length > 1) eligible.push(eligible.shift()!);
    if (!eligible.length) throw new Error("No selected model supports this image step.");
    for (;;) {
      o.signal.throwIfAborted();
      const now = Date.now();
      const until = (c: Choice) => blocked.get(key(c)) ?? 0;
      const choice = eligible.find(c => until(c) <= now);
      if (!choice) {
        const next = Math.min(...eligible.map(until));
        if (pausedUntil !== next) o.progress("Usage paused · retrying " + new Date(next).toLocaleString());
        pausedUntil = next;
        current = undefined;
        await sleep(Math.min(next - now, 2_000_000_000), undefined, { signal: o.signal });
        continue;
      }
      if (current !== choice) {
        o.progress("Usage resumed · using " + name(choice));
        pausedUntil = 0;
        current = choice;
      }
      try {
        const result = await o.attempt(choice, task);
        await persist();
        await save(file, { result });
        return result;
      } catch (e) {
        if (!(e instanceof QuotaRejected)) throw e;
        o.signal.throwIfAborted();
        // Block immediately so parallel writers do not keep choosing this model
        // while the bridge refreshes its quota reading.
        const retry = Date.now() + 5 * 60_000;
        blocked.set(key(choice), retry);
        const reset = await o.resetAt(choice).catch(() => undefined);
        if (reset && reset > Date.now()) blocked.set(key(choice), reset);
        await persist();
        if (!pausedUntil) o.progress("Usage limit · " + name(choice));
      }
    }
  };
  return { agent, clear: () => rm(dir, { recursive: true, force: true }) };
}
