import { useEffect, useState } from "react";
import * as api from "./chat-api";
import type { CatalogAccount, DisabledModels } from "./chat-types";
import { fallbackCatalog, readStored, writeStored, type ModelChoice } from "./chat-ui";
import { refreshPipelineModels, roleModel, type PipelinePreference } from "./course-models";

export const TASKS = {
  pipeline: { key: "ai.pipeline", label: "Course pipeline", hint: "Default for courses without their own model settings" },
  studyRecord: { key: "ai.studyRecord", label: "Study record", hint: "Reading your dialogues for questions, gaps and a summary per concept" },
} as const;
export type Task = keyof typeof TASKS;

const CLAUDE: ModelChoice = { agent: "claude", options: {} };
const stored = (task: Task) => readStored<PipelinePreference | null>(`padsync.${TASKS[task].key}`, null);

/** Course work follows the pipeline orchestrator. Only study records inherit chat. */
export function taskModel(task: Task): ModelChoice {
  const saved = stored(task);
  if (task === "pipeline") {
    // An empty planner exception selects Automatic even with a fixed base.
    // Automatic setups with other exceptions can also have a placeholder agent.
    const planner = saved?.tasks?.roles.planner;
    if (planner || !saved?.options.model) return roleModel("planner", planner);
  }
  if (saved) return { agent: saved.agent, options: saved.options };
  return readStored<ModelChoice | null>("padsync.chat.defaultModel", null) ?? CLAUDE;
}

/** Standalone drafts can start without opening Sources or its model picker. */
export async function pipelineJobModel() {
  await refreshPipelineModels();
  return taskModel("pipeline");
}

/** A job's model choice (null: following the chat's default), kept in step with the server. */
export function useTaskModel(task: Task): [ModelChoice | null, (next: ModelChoice | null) => Promise<void>] {
  // A newly synced chat default can change the effective model even when choice stays null.
  const [{ choice }, setState] = useState(() => ({ choice: stored(task) }));
  const setChoice = (value: ModelChoice | null) => setState({ choice: value });
  useEffect(() => {
    let live = true;
    api
      .getPrefs()
      .then(({ prefs }) => {
        const next = (prefs[TASKS[task].key] as ModelChoice | undefined) ?? null;
        writeStored(`padsync.${TASKS[task].key}`, next);
        if (prefs["chat.defaultModel"] !== undefined) writeStored("padsync.chat.defaultModel", prefs["chat.defaultModel"]);
        if (live) setChoice(next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [task]);
  const set = async (next: ModelChoice | null) => {
    const before = choice;
    setChoice(next);
    writeStored(`padsync.${TASKS[task].key}`, next);
    try {
      await api.putPref(TASKS[task].key, next);
    } catch (e) {
      setChoice(before);
      writeStored(`padsync.${TASKS[task].key}`, before);
      throw e;
    }
  };
  return [choice, set];
}

/** The Mac's logins and their models (what the chat's picker lists), and the ones turned off. */
export function useModelCatalog(): { accounts: CatalogAccount[]; fallback: boolean; disabled: DisabledModels } {
  const [catalog, setCatalog] = useState<CatalogAccount[] | null>(null);
  const [disabled, setDisabled] = useState<DisabledModels>(() => readStored("padsync.chat.disabledModels", {}));
  useEffect(() => {
    let live = true;
    api.getCatalog().then((d) => live && setCatalog(d.accounts)).catch(() => {});
    api
      .getPrefs()
      .then(({ prefs }) => live && setDisabled((prefs["chat.disabledModels"] as DisabledModels | undefined) ?? {}))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return { accounts: catalog?.length ? catalog : fallbackCatalog(), fallback: !catalog?.length, disabled };
}
