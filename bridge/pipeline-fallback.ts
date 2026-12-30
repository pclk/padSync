import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CatalogAccount } from "./catalog.ts";
import { cleanOptions, type Agent, type JobOptions } from "./lib.ts";
import type { pipelineMeter } from "./pipeline-tokens.ts";
import type { RecoveryStatus, RunRouting } from "./live-routing.ts";
import { MECHANICAL_MODEL_PHASES, resolveMechanicalChoices } from "./pipeline-opt.ts";
import { roleDefaults, roleFor, roles, type Role, type RoleSettings } from "./course-workflow.ts";
import type { AgentTask } from "./pipeline.ts";

export type Choice = { agent: Agent; options: JobOptions; role?: Role; fallback?: boolean };
type Task = Parameters<AgentTask>[0];
type PendingResult = { output: string; text: string };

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
function providerStatus(message: string, code: number) {
  // A page number, file name or character position is not an HTTP status.
  return new RegExp("(?:^|\\b(?:http(?:/\\d(?:\\.\\d)?)?|api error|status(?: code)?|response|error)[: =]+)" + code + "\\b", "i").test(message.trim());
}

export function quotaError(message: string) {
  return /\b(?:usage[_ -]limit(?:[_ -]reached)?|rate[_ -]limit(?:ed|[_ -]exceeded)?|too many requests|resource[_ ]exhausted|quota[_ -](?:has been )?(?:exceeded|exhausted)|exceeded (?:your |the )?(?:current )?quota|out of (?:extra )?(?:usage|credits)|(?:hit|reached|exceeded) (?:your |the )?(?:(?:claude|codex|weekly|session|plan|5.hour|daily|model) )*limit|credit balance is too low)\b/i.test(message) || providerStatus(message, 429);
}

export class QuotaRejected extends Error {}

/** Resolve every explicit override against the bridge's enabled catalog. A
 * stale model must never fall through to a different account or a CLI default. */
export function liveRoute(
  primary: Choice, originals: Choice[], mechanical: unknown, review: boolean,
  routing: RunRouting | null | undefined, accounts: CatalogAccount[], disabled: Record<string, string[]> = {}, roleSettings?: RoleSettings,
): Route {
  const resolve = (id: string, effort?: string): Choice => {
    const account = accounts.find(a => id.startsWith(a.agent + ":" + a.id + ":"));
    const model = account?.models.find(m => id === account.agent + ":" + account.id + ":" + m.id);
    if (!account || !model || disabled[account.id]?.includes(model.id))
      throw new Error("Model unavailable on this Mac. Reload the model list or select another login.");
    const options = cleanOptions(account.agent, {
      account: account.id === "claude" ? undefined : account.id, model: model.id, effort,
    });
    if (options.model !== model.id || (options.account ?? account.agent) !== account.id ||
        (effort && (!model.efforts.includes(effort) || options.effort !== effort)))
      throw new Error("Unsupported login, model or effort. Choose another model or use its default effort.");
    return { agent: account.agent, options };
  };
  try {
    // An explicit live recovery route supersedes the saved role map for this job.
    if (roleSettings && !routing) {
      const byRole: Partial<Record<Role, Choice[]>> = {};
      const unavailable: Partial<Record<Role, string>> = {};
      for (const role of roles) {
        const def = roleDefaults[role];
        const saved = roleSettings[role];
        const account = accounts.find(a => a.agent === def.provider && !disabled[a.id]?.includes(def.model)
          && a.models.some(m => m.id === def.model));
        const id = saved?.model || (account && [account.agent, account.id, def.model].join(":"));
        const list: Choice[] = [];
        const add = (id: string | undefined, effort?: string, fallback = false) => {
          if (!id) return;
          try {
            const choice = resolve(id, effort || undefined);
            if (role === "maths" && choice.agent === "antigravity") return;
            if (!list.some(c => key(c) === key(choice))) list.push({ ...choice, role, fallback });
          } catch { /* An unavailable choice never falls through to a CLI default. */ }
        };
        add(id, saved?.effort ?? (saved?.model ? undefined : def.effort));
        add(saved?.fallback, saved?.fallbackEffort, true);
        // Task-specific fallback comes first, then the course's ordered list.
        if (Array.isArray(saved?.backups)) for (const backup of saved.backups) add(backup?.model, backup?.effort, true);
        byRole[role] = list;
        if (!list.length) unavailable[role] = def.label + " model unavailable. Check the login or choose a live recovery model.";
      }
      return { choices: originals, byRole, unavailable, applied: null };
    }
    const lead = routing?.primary ? resolve(routing.primary, routing.effort) : primary;
    const backups = routing?.fallbacks?.map(id => resolve(id)) ?? originals.slice(1);
    const choices = [lead, ...backups.filter(c => key(c) !== key(lead))];
    const mode = routing?.mechanical ?? mechanical;
    if (routing?.mechanical && !["primary", "auto"].includes(routing.mechanical)) resolve(routing.mechanical);
    return {
      choices, mechanicalChoices: resolveMechanicalChoices(mode, choices, accounts, disabled),
      separateReview: routing?.separateReview ?? review, applied: routing ?? null,
    };
  } catch (e) {
    return { choices: originals, error: (e as Error).message };
  }
}

export class ProviderUnavailable extends Error {
  readonly retryMs?: number;
  constructor(message: string, retryMs?: number) { super(message); this.retryMs = retryMs; }
}
export class RouteChanged extends Error {}
/** A malformed inline answer can be retried once via the normal file protocol. */
export class RetryWithFiles extends Error {}
/** An answer that can't be read as JSON. The same model is asked once more: a long answer slips now and then. */
export class UnreadableAnswer extends Error {}

export function providerFailure(message: string) {
  if (quotaError(message)) return new QuotaRejected(message);
  if (/\b(?:unauthorized|failed to authenticate|authentication (?:failed|required|error)|invalid api key|invalid[_ -]grant|not (?:logged|signed) in|please (?:log|sign) in|token (?:expired|revoked)|model[_ -]not[_ -]found|unsupported model|unknown model|model .{0,100}(?:not available|unavailable|does not exist|not found|not supported)|access to .{1,80}model|ENOENT)\b/i.test(message) || providerStatus(message, 401) || providerStatus(message, 403))
    return new ProviderUnavailable("Check the login and model access, then retry or change models.");
  if (/\b(?:service unavailable|overloaded_error|bad gateway|connection (?:reset|refused)|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network is unreachable)\b/i.test(message) || [502, 503, 504, 529].some(code => providerStatus(message, code)))
    return new ProviderUnavailable("Provider unreachable. Check the connection, then retry or change models.", 60_000);
}

// A CLI may emit a plain-text refusal on stdout even when it exits successfully.
// Don't classify arbitrary JSON, generated page text or quoted source material.
export function providerRefusal(output: string) {
  const text = output.trimStart().slice(0, 280).replace(/\s+/g, " ");
  if (/^(?:you[’'](?:ve|re) |you (?:have|hit|reached) |your (?:usage|credit|plan)|api error|error:|usage.limit|rate.limit|quota |credit balance|too many requests|HTTP \d|please (?:log|sign) in|not (?:logged|signed) in|failed to authenticate|authentication (?:failed|required)|invalid api key)/i.test(text))
    return providerFailure(text);
}

interface Route {
  /** With an explicit token allowance, wait for each usage receipt. */
  serial?: boolean;
  byRole?: Partial<Record<Role, Choice[]>>;
  unavailable?: Partial<Record<Role, string>>;
  choices: Choice[];
  mechanicalChoices?: Choice[];
  separateReview?: boolean;
  error?: string;
  applied?: RunRouting | null;
  retryToken?: string;
}

interface Options extends Route {
  route?: () => Promise<Route>;
  report?: (status: RecoveryStatus) => void;
  pollMs?: number;
  signal: AbortSignal;
  progress: (line: string) => void;
  reserveUntil?: (choice:Choice)=>number;
  resetAt: (choice: Choice) => Promise<number | undefined>;
  attempt: (choice: Choice, task: Task, fileMode?: boolean) => Promise<unknown>;
  directory: string;
  meter?: ReturnType<typeof pipelineMeter>;
}

// Checkpoints are private to this job. Include the normalized prompt and all
// inputs so a reclaimed job never reuses output for a changed task.
function taskKey(task: Task) {
  const hash = createHash("sha256").update(JSON.stringify([task.label, task.phase, task.prompt("."), task.outFile, task.images, task.recipe, task.escalate, ...(task.independentInk ? ["independent-ink"] : [])]));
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
  const errors = new Map<string, string>(state?.errors ?? []);
  const transient = new Set<string>(state?.transient ?? []);
  // After a reset or manual retry, send one probe per model. Other OCR
  // workers wait until it succeeds before spending more calls on that model.
  const probing = new Set<string>();
  // Calls in flight finish normally. After a rejection, admit one new reader,
  // then restore one slot per success instead of flooding a fallback account.
  let readerWindow = 3;
  let reading = 0;
  let running = 0;
  let pressure = 0;
  let lastRetry: string | undefined = state?.retryToken;
  let saving = Promise.resolve();
  function persist() {
    saving = saving.then(() => save("state.json", {
      limits: [...blocked], errors: [...errors], transient: [...transient], retryToken: lastRetry, usage: o.meter?.result(),
    }));
    return saving;
  }

  let current = name(o.choices[0]);
  let lastPause = "";
  const waiting = new Map<symbol, { task: string; reason: string; until?: number }>();
  const agent: AgentTask = async task => {
    o.signal.throwIfAborted();
    const file = taskKey(task) + ".json";
    const checkpoint = await read(file);
    if (checkpoint) return checkpoint.result;
    const ticket = Symbol();
    let fileMode = false, askedAgain = false;
    try {
      for (;;) {
        o.signal.throwIfAborted();
        const route = o.route ? await o.route() : o;
        o.signal.throwIfAborted();
        const mechanical = route.mechanicalChoices ?? [];
        const role = task.independentInk ? "writer" : task.escalate ? "planner" : roleFor(task.phase);
        const pool = route.byRole?.[role] ?? (task.phase && MECHANICAL_MODEL_PHASES.has(task.phase)
          ? [...mechanical, ...route.choices.filter(c => !mechanical.some(m => key(m) === key(c)))]
          : route.choices);
        const seesImages = (c: Choice) => !task.images?.length || c.agent !== "antigravity";
        let eligible = pool.filter(seesImages);
        // A reviewer that can't open pictures leaves the pages it should check them against to
        // another role's model: the planner, which didn't write the text, before the writer.
        if (task.phase === "check" && task.images?.length && !eligible.length)
          eligible = (["planner", "writer"] as const).map(r => (route.byRole?.[r] ?? []).filter(seesImages)).find(l => l.length) ?? [];
        // An optional image check must not park an entire study job on a
        // text-only reviewer. The caller withholds only the flagged claims.
        if (task.phase==="check" && task.images?.length && !eligible.length)
          throw new Error("Choose an image-capable reviewer to check flagged originals.");
        if (task.phase === "write" && task.images?.length && task.files["practice.json"] && !eligible.length)
          throw new Error("No image-capable writer for optional practice answers.");
        if (route.separateReview && task.phase === "check" && eligible.length > 1) eligible.push(eligible.shift()!);
        // Consume each explicit retry just once, including across a restart.
        if (route.retryToken && route.retryToken !== lastRetry && !route.error) {
          lastRetry = route.retryToken;
          for (const c of [...mechanical, ...route.choices, ...Object.values(route.byRole ?? {}).flat()]) {
            const id = key(c);
            if (blocked.has(id) || errors.has(id)) blocked.set(id, 0);
            errors.delete(id);
            transient.delete(id);
          }
          await persist();
        }
        // Re-evaluate plan windows on each pass. Unlike a provider rejection
        // these readings can change while a different role keeps working.
        const reserve = new Map(eligible.map(c=>[c,o.reserveUntil?.(c) ?? 0]));
        const until = (c: Choice) => Math.max(blocked.get(key(c)) ?? 0,reserve.get(c) ?? 0);
        const choice = !route.error && eligible.find(c => !errors.has(key(c)) && until(c) <= Date.now());
        if (choice && (probing.has(key(choice)) || (route.serial && running > 0) ||
            (task.source && reading >= readerWindow))) {
          waiting.delete(ticket);
          await sleep(o.pollMs ?? 1000, undefined, { signal: o.signal });
          continue;
        }
        const describe = (selected?: Choice) => {
          const first = waiting.values().next().value;
          o.report?.({
            primary: route.byRole ? (pool[0] ? name(pool[0]) : roleDefaults[role].label) : name(route.choices[0]),
            mechanical: mechanical.map(name), fallbacks: (route.byRole ? pool : route.choices).slice(1).map(name),
            separateReview: !!route.separateReview, selected: selected ? name(selected) : undefined,
            applied: route.applied, retryToken: lastRetry, ...first,
          });
        };
        if (!choice) {
          const next = route.error ? Infinity : Math.min(...eligible.filter(c => !errors.has(key(c))).map(until));
          const reason = route.error ?? route.unavailable?.[role] ?? (!eligible.length ? "Choose an image-capable model for this step." :
            Number.isFinite(next) ? (eligible.some(c => transient.has(key(c)) && until(c) === next)
              ? "Provider unreachable · retrying " : eligible.some(c=>reserve.get(c)===next)
                ? "Plan reserve reached · retrying " : "Usage paused · retrying ") + new Date(next).toLocaleString() :
            errors.get(key(eligible[0])) ?? "Choose another model.");
          if (!o.route && !Number.isFinite(next)) throw new Error(reason);
          waiting.set(ticket, { reason, task: task.label, ...(Number.isFinite(next) ? { until: next } : {}) });
          describe();
          if (lastPause !== reason) o.progress(reason);
          lastPause = reason;
          current = "";
          // Check live controls even when the provider's reset is hours away.
          await sleep(Math.max(1, Math.min(next - Date.now(), o.pollMs ?? 3000)), undefined, { signal: o.signal });
          continue;
        }
        waiting.delete(ticket);
        describe(choice);
        if (current !== name(choice)) {
          if (!waiting.size) {
            const status = choice.role && !lastPause ? roleDefaults[choice.role].label : "Usage resumed";
            o.progress(status + " · using " + name(choice));
          }
          lastPause = "";
          current = name(choice);
        }
        const id = key(choice);
        const probe = blocked.has(id);
        if (probe) probing.add(id);
        const generation = pressure;
        running++;
        if (task.source) reading++;
        try {
          const result = fileMode ? await o.attempt(choice, task, true) : await o.attempt(choice, task);
          if (task.source && generation === pressure) readerWindow = Math.min(3, readerWindow + 1);
          if (probe) {
            blocked.delete(id);
            transient.delete(id);
          }
          await persist();
          await save(file, { result });
          return result;
        } catch (e) {
          o.signal.throwIfAborted();
          if (e instanceof RouteChanged) continue;
          if (e instanceof RetryWithFiles && !fileMode) {
            fileMode = true;
            await persist();
            o.progress(task.label + " · invalid inline output, retrying with files");
            continue;
          }
          if (e instanceof UnreadableAnswer && !askedAgain) {
            askedAgain = true;
            await persist();
            o.progress(task.label + " · the answer couldn't be read, asking again");
            continue;
          }
          if (task.source && (e instanceof QuotaRejected || e instanceof ProviderUnavailable)) {
            readerWindow = 1;
            pressure++;
          }
          if (e instanceof ProviderUnavailable && o.route) {
            // Retry a transport outage once. Auth failures and a second
            // outage wait for the user or another configured model.
            if (e.retryMs && !transient.has(id)) {
              transient.add(id);
              blocked.set(id, Date.now() + e.retryMs);
            } else {
              errors.set(id, e.message);
            }
            await persist();
            continue;
          }
          if (!(e instanceof QuotaRejected)) { await persist(); throw e; }
          // Other concurrent tasks must see this limit before the quota lookup.
          const retry = Date.now() + 5 * 60_000;
          transient.delete(id);
          blocked.set(id, retry);
          // The reset lookup can itself be interrupted. Remember the rejection
          // and the call it cost before waiting on the provider.
          await persist();
          const reset = await o.resetAt(choice).catch(() => undefined);
          if (reset && reset > Date.now() && blocked.get(id) === retry) {
            blocked.set(id, reset);
            await persist();
          }
          if (!lastPause) o.progress("Usage limit · " + name(choice));
        } finally {
          running--;
          if (task.source) reading--;
          if (probe) probing.delete(id);
        }
      }
    } finally {
      waiting.delete(ticket);
    }
  };
  // A complete result is independent of the claim that made it. Never store
  // a lease in it. Delivery always uses the current claim of this same job.
  const final = await read("final.json");
  return {
    agent,
    persistUsage: persist,
    final: typeof final?.output === "string" && typeof final.text === "string" ? final as PendingResult : undefined,
    saveFinal: (result: PendingResult) => save("final.json", result),
    clear: () => rm(dir, { recursive: true, force: true }),
  };
}
