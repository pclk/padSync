// Token-efficiency helpers for the course pipeline (bridge/padsync-bridge.ts):
// 1. Lean system prompt + single-turn direct-JSON mode so Claude pipeline calls avoid
//    Claude Code's ~18K coding-agent system prompt and multi-turn Read/Write loops.
// 2. Phase-aware effort capping so mechanical extraction/OCR phases use low effort
//    while pedagogical writing and verification keep the user's chosen effort.
// Erasable TypeScript only (see bridge/lib.ts).

import { join } from "node:path";
import type { Agent, JobOptions } from "./lib.ts";
import type { RunPhase } from "./steps.ts";

/** Concise system prompt replacing Claude Code's coding-agent prompt for pipeline calls. */
export const PIPELINE_SYSTEM_PROMPT =
  "You are a precise academic study-material processor for padSync. Follow the user's instructions and output format exactly. Never invent facts, quotes, or citations not present in the provided sources.";

/** Maximum total character length of text inputs to inline in a single-turn prompt. */
export const INLINE_TEXT_MAX = 250_000;

/** Mechanical phases that do not benefit from extended reasoning above "low". */
export const LOW_EFFORT_PHASES: ReadonlySet<RunPhase> = new Set(["maths", "breakdown", "summary"]);

/** Caps reasoning effort to "low" for mechanical phases without raising unset/lower effort. */
export function phaseEffortOptions(
  options: JobOptions,
  phase: RunPhase | undefined,
  supportedEfforts?: string[],
): JobOptions {
  if (!phase || !LOW_EFFORT_PHASES.has(phase)) return options;
  if (!options.effort || options.effort === "low" || options.effort === "minimal") return options;
  if (supportedEfforts && !supportedEfforts.includes("low")) return options;
  return { ...options, effort: "low" };
}

/** Whether a pipeline call can run as a single-turn direct-JSON Claude invocation without tools. */
export function canDirectJson(
  provider: Agent,
  hasHarness: boolean,
  files: Record<string, string | Uint8Array>,
  images?: string[],
): boolean {
  if (provider !== "claude" || hasHarness) return false;
  const imageSet = new Set(images ?? []);
  let totalChars = 0;
  for (const [name, data] of Object.entries(files)) {
    if (typeof data !== "string") {
      if (!imageSet.has(name)) return false;
      continue;
    }
    totalChars += data.length;
    if (totalChars > INLINE_TEXT_MAX) return false;
  }
  return true;
}

/**
 * Rewrites a file-based pipeline prompt into a single-turn direct-JSON prompt with
 * all text inputs inlined. Binary images remain attached via stream-json inlineImages.
 */
export function buildDirectJsonPrompt(
  basePrompt: string,
  dir: string,
  files: Record<string, string | Uint8Array>,
  outFile: string,
  clean: (s: string) => string = (s) => s,
): string {
  const escapedOut = outFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const writeRe = new RegExp(`Write \`out/${escapedOut}\`\\s*:?`);
  let text = basePrompt;
  const textEntries: [string, string][] = [];
  for (const [name, data] of Object.entries(files)) {
    if (typeof data !== "string") continue;
    textEntries.push([name, clean(data)]);
    const full = join(dir, name);
    if (text.includes(full)) text = text.split(full).join(name);
  }
  const directInstruction =
    "Return the following JSON directly as your complete answer. Do not use a markdown code fence, add commentary, or call any tools:";
  if (writeRe.test(text)) {
    text = text.replace(writeRe, directInstruction);
  } else {
    text = `${text}\n\nReturn ONLY the valid JSON object for \`out/${outFile}\` as your complete answer, with no markdown code fence or commentary.`;
  }
  if (!textEntries.length) return text;
  const sections = textEntries.map(([name, body]) => `### File: ${name}\n${body}`);
  return `${text}\n\n## Input files\n\n${sections.join("\n\n")}`;
}

/** Parses JSON from a model's direct text reply, tolerating optional code fences or wrapper text. */
export function parseJsonOutput(raw: string): unknown {
  const trimmed = raw.trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*\n?|\n?\s*```$/gi, "").trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    // Fall back to the outermost JSON object or array if the model added brief wrapper text.
    const firstObj = unfenced.indexOf("{");
    const lastObj = unfenced.lastIndexOf("}");
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(unfenced.slice(firstObj, lastObj + 1));
      } catch {
        // try array below
      }
    }
    const firstArr = unfenced.indexOf("[");
    const lastArr = unfenced.lastIndexOf("]");
    if (firstArr !== -1 && lastArr > firstArr) {
      return JSON.parse(unfenced.slice(firstArr, lastArr + 1));
    }
    throw new SyntaxError("Invalid JSON output");
  }
}
