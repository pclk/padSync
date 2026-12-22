import { useEffect, useState } from "react";
import * as api from "./chat-api";
import type { CatalogAccount, DisabledModels } from "./chat-types";
import { fallbackCatalog, readStored, writeStored, type ModelChoice } from "./chat-ui";

// The exact model each AI job outside the chat runs on: the agent (Claude, Codex, Antigravity),
// the login, the model and the effort, picked with the chat's own ModelPicker. Saved as a synced
// pref per job (worker/src/api/account.ts), cached here so a job can be sent without waiting.
// Unset, a job follows the chat's default model (chat.defaultModel), and without that, Claude's.
// The chat itself (and what goes through it: dialogue mode, prompts, the cards chat) uses the
// picker in its composer.

export const TASKS = {
  pipeline: { key: "ai.pipeline", label: "Course pipeline", hint: "Default for courses without their own model settings" },
  studyRecord: { key: "ai.studyRecord", label: "Study record", hint: "Reading your dialogues for questions, gaps and a summary per concept" },
} as const;
export type Task = keyof typeof TASKS;

const CLAUDE: ModelChoice = { agent: "claude", options: {} };
const stored = (task: Task) => readStored<ModelChoice | null>(`padsync.${TASKS[task].key}`, null);

/** The model a job runs on now: its own choice, else the chat's default, else Claude's default. */
export function taskModel(task: Task): ModelChoice {
  const saved = stored(task);
  if (saved) return { agent: saved.agent, options: saved.options };
  return readStored<ModelChoice | null>("padsync.chat.defaultModel", null) ?? CLAUDE;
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
