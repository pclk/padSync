import type { RecoveryStatus } from "../../bridge/live-routing";
import { PHASE_LABELS, type RunStep } from "./run-steps";

type Call = Pick<RunStep, "title" | "model" | "account" | "phase" | "source">;
type Recovery = Pick<RecoveryStatus, "reason" | "task" | "limit" | "selected" | "failedCount" | "reading">;
const routingLine = /^Usage (?:paused|resumed|limit) · /;
/** How the bridge counts its files and weeks: "(7/149) Deadlines.md". */
const countLine = /^\((\d+)\/(\d+)\)\s*(.*)$/;

/** A bridge keeps its last routing message at the end of every heartbeat,
 * even if other calls have since resumed. Keep history out of live captions. */
export function progressLines(output: string) {
  return output.split("\n").filter(line => line && !routingLine.test(line)).join("\n");
}

/** The bridge's counts as a person reads them: "File 7 of 149 · Deadlines.md", "Week 3 · 2 of 5".
 * Only for the screen: `pipelineProgress` reads the lines as the bridge sent them. */
export function countsInWords(output: string) {
  return output.split("\n").map(line => {
    const [, index, total, name] = countLine.exec(line.trim()) ?? [];
    if (!index) return line;
    const count = `${index} of ${total}`;
    return /^Week \d/.test(name) ? `${name} · ${count}` : ["File " + count, name].filter(Boolean).join(" · ");
  }).join("\n");
}

function position(output: string) {
  for (const line of output.split("\n").reverse()) {
    const match = countLine.exec(line.trim());
    if (!match) continue;
    const index = Number(match[1]), total = Number(match[2]);
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(index) || index < 1 || index > total) return;
    const [, file, detail] = /^(.*?)(?:: (transcribing|reading the maths on pages? .*|part \d+ of \d+|pictures|adding to Lectern))?$/i.exec(match[3])!;
    const week = /^Week \d+$/.test(file);
    return { done: index - 1, total, stage: week ? "weeks" as const : "sources" as const, file, detail };
  }
}

export function runFraction(output: string) {
  const item = position(output);
  if (!item) return null;
  const { done, total, stage } = item;
  return { done, total, stage };
}

export type PipelineProgress = ReturnType<typeof pipelineProgress>;

/** The index marks the START of a file or week. Finished attempts may include
 * failed files. Avoid reporting either the current one or a retry as a success. */
export function pipelineProgress(output: string, control: { paused: boolean } | undefined,
  recovery: Recovery | undefined, active: Call[]) {
  const item = position(output);
  const latest = active[0];
  const model = latest ? [latest.model, latest.account].filter(Boolean).join(" · ") : recovery?.selected;
  const manual = !!control?.paused;
  // An explicit structured wait can coexist with other workers still running.
  const legacy = !recovery && !latest ? output.split("\n").findLast(l => routingLine.test(l)) : undefined;
  const waiting = recovery?.reason || (legacy?.startsWith("Usage paused") ? legacy : undefined);
  const limit = recovery?.limit;
  const reason = manual ? "Manually paused" : limit ? "Run " + limit + " limit reached" : waiting;
  const blocked = !!reason && !active.length;
  const status = manual ? active.length ? "Pausing" : "Paused" :
    blocked ? limit ? "Limit reached" : waiting?.startsWith("Usage paused") ? "Usage paused" : "Waiting" : "Running";
  const stage = latest?.phase && PHASE_LABELS[latest.phase];
  const task = latest?.title || recovery?.task;
  const caption = latest ? stage || task : item?.detail || (item?.stage === "weeks" ? "Preparing pages" : item ? "Processing files" : "Preparing run");
  const progress = item && {
    done: item.done, total: item.total, stage: item.stage,
    position: (item.stage === "weeks" ? "Week " : "File ") + (item.done + 1) + " of " + item.total,
    file: item.stage === "sources" ? latest?.source?.name ?? item.file : item.file,
    sourceId: item.stage === "sources" ? latest?.source?.id : undefined,
  };
  return {
    ...progress, status, blocked, model, task, caption,
    active: active.length, failed: recovery?.failedCount ?? 0,
    message: !reason ? undefined : blocked ? reason : manual || limit ? "Finishing active calls · " + reason :
      "Another task is waiting" + (recovery?.task ? " · " + recovery.task : ""),
  };
}
