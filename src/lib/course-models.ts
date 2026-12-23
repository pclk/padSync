import { defaultModel, roleDefaults, roles, type Role, type RoleSetting, type RoleSettings, type Workflow } from "../../bridge/course-workflow";
import { getPrefs, putPref } from "./chat-api";
import { readStored, writeStored, type ModelChoice } from "./chat-ui";
import type { Processing } from "./course-processing";
import type { ChatAgent } from "./chat-types";

export const taskLabels: Record<Role, string> = {
  planner: "Orchestrator (concepts and plans)", reader: "Read files", maths: "Transcribe maths",
  writer: "Write study pages", reviewer: "Check claims",
};

// A missing base model means Automatic. Only exceptions are stored, so editing
// the base never rewrites a task the user explicitly configured.
export interface CourseModels {
  base: RoleSetting;
  roles: RoleSettings;
  fallbacks: RoleSetting[];
  escalate: boolean;
}
export const automaticModels: CourseModels = { base: {}, roles: {}, fallbacks: [], escalate: true };
export type CourseSelection = CourseModels | "pipeline" | null;
export type ModelEdit = { selection: CourseModels | "pipeline"; saveDefault?: boolean };
export type PipelinePreference = ModelChoice & { tasks?: Omit<CourseModels, "base"> };
const key = "padsync.ai.pipeline";

export function modelSetting(choice: ModelChoice): RoleSetting {
  const { model, account, effort } = choice.options;
  return model ? { model: [choice.agent, account ?? choice.agent, model].join(":"), effort } : {};
}

export function modelChoiceFor(setting: RoleSetting): ModelChoice | undefined {
  if (!setting.model) return;
  const [agent, login, ...model] = setting.model.split(":");
  return { agent: agent as ChatAgent, options: {
    account: login === "claude" ? undefined : login, model: model.join(":"), effort: setting.effort || undefined,
  } };
}

/** Use the same model and effort for a queued step and a standalone course job. */
export function roleModel(role: Role, setting?: RoleSetting): ModelChoice {
  const def = roleDefaults[role];
  return (setting && modelChoiceFor(setting)) ?? {
    agent: def.provider, options: { model: def.model, effort: (setting?.effort ?? def.effort) || undefined },
  };
}

// A mixed or automatic run cannot calibrate estimates for a single model.
export function singleModel(config: CourseModels) {
  return Object.keys(config.roles).length ? undefined : modelChoiceFor(config.base);
}

export function pipelineModels(): CourseModels {
  const saved = readStored<PipelinePreference | null>(key, null);
  return saved ? { ...automaticModels, ...saved.tasks, base: modelSetting(saved) } : automaticModels;
}

// A review can race with a save. An older response must not put back a
// previous pipeline default. Keep the last good snapshot when offline.
let revision = 0;
let loading: Promise<void> | undefined;
export function refreshPipelineModels() {
  if (loading) return loading;
  const before = revision;
  loading = getPrefs(AbortSignal.timeout(2500)).then(({ prefs }) => {
    if (revision === before && prefs) writeStored(key, prefs["ai.pipeline"] ?? null);
  }).catch(() => {}).finally(() => { loading = undefined; });
  return loading;
}

export async function savePipelineModels({ base, ...tasks }: CourseModels) {
  const choice = modelChoiceFor(base);
  const custom = Object.keys(tasks.roles).length || tasks.fallbacks.length || !tasks.escalate;
  const value: PipelinePreference | null = custom ? { ...(choice ?? { agent: "claude", options: {} }), tasks } : choice ?? null;
  await putPref("ai.pipeline", value);
  revision++;
  writeStored(key, value);
}

export function legacyModels(workflow: Workflow, processing: Processing): CourseModels | undefined {
  if (workflow.useRoles || workflow.mode !== "manual") {
    if (!Object.keys(workflow.roles).length && workflow.escalate) return;
    return { ...automaticModels, roles: workflow.roles, escalate: workflow.escalate };
  }
  if (processing.model || processing.fallbacks?.length) {
    return { ...automaticModels, base: processing.model ? modelSetting(processing.model) : {},
      fallbacks: (processing.fallbacks ?? []).map(modelSetting) };
  }
}

export function effectiveModels(selection: CourseSelection, workflow: Workflow, processing: Processing) {
  const local = selection === "pipeline" ? undefined : selection ?? legacyModels(workflow, processing);
  return { config: local ?? pipelineModels(), inherited: !local };
}

export function taskSettings(config: CourseModels): RoleSettings {
  const result: RoleSettings = {};
  for (const role of roles) {
    const choice = config.roles[role] ?? config.base;
    const backups = config.fallbacks.filter(f => f.model && f.model !== choice.model && f.model !== choice.fallback
      && (role !== "maths" || !f.model?.startsWith("antigravity:")));
    if (Object.keys(choice).length || backups.length) result[role] = { ...choice, ...(backups.length ? { backups } : {}) };
  }
  return result;
}

export interface CourseModelOption {
  id: string;
  label: string;
  name: string;
  account: string;
  effortOptions: string[];
  defaultEffort?: string;
  quota: string;
}

export function modelSummary(config: CourseModels, models: CourseModelOption[]) {
  const id = config.base.model;
  const current = models.find(m => m.id === id);
  const count = Object.keys(config.roles).length;
  const name = !id ? "Automatic" : current?.name ?? "Unavailable";
  return count === roles.length ? "By task" : count ? name + " + " + count : name;
}

export function validateModels(config: CourseModels, models: CourseModelOption[]) {
  const check = (id?: string, effort?: string, role?: Role) => {
    if (!id) return;
    const model = models.find(m => m.id === id);
    if (!model) throw new Error("A selected model is unavailable. Reload models or choose another login.");
    if (role === "maths" && id.startsWith("antigravity:")) throw new Error("Choose an image-capable model for maths.");
    if (effort && !model.effortOptions.includes(effort)) throw new Error("Unsupported effort for " + model.label + ".");
  };
  check(config.base.model, config.base.effort);
  for (const backup of config.fallbacks) check(backup.model, backup.effort);
  for (const role of roles) {
    const choice = config.roles[role] ?? config.base;
    check(choice.model, choice.effort, role);
    check(choice.fallback, choice.fallbackEffort, role);
    if (choice.fallback && choice.fallback === (choice.model || defaultModel(role, models)?.id))
      throw new Error("Choose a different fallback for " + roleDefaults[role].label + ".");
  }
}
