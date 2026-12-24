// A pipeline job can run several agents concurrently. Count each invocation's final
// usage once. Never infer hidden reasoning from the length of a streamed summary.
import type { RunPhase } from "./steps.ts";

export interface TokenCounts {
  cacheAmbiguous?: boolean;
  input: number;
  output: number;
  cached?: number;
  reasoning?: number;
}

export interface PipelineUsage extends TokenCounts {
  /** Sum of invocation durations per stage, including concurrent time. */
  phaseMs?: Partial<Record<RunPhase,number>>;
  calls: number;
  reported: number;
  fallbackModels?: string[];
  /** A subset of check, never added to the run total a second time. */
  bookChecks?: { input: number; output: number; parts: number };
  // Group reported calls by stage for future estimates.
  phases: Partial<Record<RunPhase, TokenCounts & { calls: number }>>;
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Only terminal events carry the full invocation. Claude lists cache reads and
 * writes separately from input. Codex and Antigravity include cached input in input_tokens. */
export function pipelineTokens(agent: string, line: string): TokenCounts | undefined {
  if (!line.includes('"usage"')) return;
  try {
    const event = JSON.parse(line);
    const claude = agent === "claude" && event?.type === "result";
    const agy = agent === "antigravity" && event?.event === "result";
    if (!claude && !agy && !(agent === "codex" && event?.type === "turn.completed")) return;
    const u = agy ? event.result?.usage : event.usage;
    if (!count(u?.input_tokens) || !count(u?.output_tokens)) return;
    const cached = claude ? u.cache_read_input_tokens : agy ? u.cache_read_tokens : u.cached_input_tokens;
    const reasoning = claude ? u.output_tokens_details?.thinking_tokens : agy ? u.thinking_tokens : u.reasoning_output_tokens;
    const writes = claude && count(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0;
    return {
      input: u.input_tokens + writes + (claude && count(cached) ? cached : 0),
      output: u.output_tokens,
      ...(count(cached) ? !claude && cached > u.input_tokens ? {cacheAmbiguous:true} : { cached } : {}),
      ...(count(reasoning) ? { reasoning } : {}),
    };
  } catch { return; }
}

function add(a: TokenCounts, b: TokenCounts) {
  if(b.cacheAmbiguous)a.cacheAmbiguous=true;
  a.input += b.input;
  a.output += b.output;
  for (const key of ["cached", "reasoning"] as const) {
    if (a[key] === undefined || b[key] === undefined) delete a[key];
    else a[key] += b[key];
  }
}

export function pipelineMeter(now=Date.now) {
  const totals: PipelineUsage = { calls: 0, reported: 0, input: 0, output: 0, phases: {} };
  return {
    restore(snapshot: PipelineUsage) { Object.assign(totals, snapshot); },
    begin(agent: string, phase?: RunPhase, fallback?: string, bookParts?: number) {
      if (fallback && !totals.fallbackModels?.includes(fallback)) (totals.fallbackModels ??= []).push(fallback);
      totals.calls++;
      const started=now();
      let reported = false;
      return (line: string) => {
        if (reported) return;
        const usage = pipelineTokens(agent, line);
        if (!usage) return;
        reported = true;
        if (totals.reported++ === 0) Object.assign(totals, usage);
        else add(totals, usage);
        if (phase === "check" && bookParts !== undefined) {
          const checks = totals.bookChecks ??= { input: 0, output: 0, parts: 0 };
          checks.input += usage.input;
          checks.output += usage.output;
          checks.parts += bookParts;
        }
        if (phase) {
          const ms=totals.phaseMs ??= {};
          ms[phase]=(ms[phase]??0)+Math.max(0,now()-started);
          const group = totals.phases[phase];
          if (!group) totals.phases[phase] = { ...usage, calls: 1 };
          else { add(group, usage); group.calls++; }
        }
      };
    },
    result: () => totals,
  };
}

// A soft guard between model calls. Use total reported input (including cache
// reads) and output once. Thinking is already part of the output.
export function reachedLimit(usage: Pick<PipelineUsage, "input" | "output" | "calls">, calls: number, tokens: number) {
  if (Number.isSafeInteger(calls) && calls > 0 && usage.calls >= calls) return "model call";
  if (Number.isSafeInteger(tokens) && tokens > 0 && usage.input + usage.output >= tokens) return "token";
  return undefined;
}
