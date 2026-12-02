"use client";

import { useState } from "react";
import { TASKS, taskModel, useModelCatalog, useTaskModel, type Task } from "@/lib/task-models";
import { ModelPicker } from "./chat/ModelPicker";

/**
 * The exact model an AI job outside the chat runs on (src/lib/task-models.ts), with the chat's own
 * picker: every login on the Mac, its models and the effort. "Use chat default" goes back to
 * following the chat's default model.
 */
export function TaskModelPicker({ task, showLabel = false }: { task: Task; showLabel?: boolean }) {
  const { accounts, fallback, disabled } = useModelCatalog();
  const [choice, setChoice] = useTaskModel(task);
  const [error, setError] = useState("");
  const value = choice ?? taskModel(task);
  const save = (next: Parameters<typeof setChoice>[0]) => {
    setError("");
    setChoice(next).catch((e: Error) => setError(`Couldn't save: ${e.message}`));
  };
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1" data-task-model={task}>
      <ModelPicker accounts={accounts} disabledModels={disabled} fallback={fallback} value={value} onChange={save} prefix={showLabel ? undefined : TASKS[task].label} />
      {choice ? (
        <button className="rounded-md px-1.5 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-800" onClick={() => save(null)} title="Run on the chat's default model again">
          Use chat default
        </button>
      ) : (
        <span className="text-xs text-slate-400">(chat default)</span>
      )}
      {error && <span className="text-xs text-rose-600">{error}</span>}
    </span>
  );
}
