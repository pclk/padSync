// Wire types and defaults shared by the Mac bridge and both Sources interfaces.
import type { RunPhase } from "./steps.ts";

export const roleDefaults = {
  planner: { label: "Orchestrator", provider: "codex", model: "gpt-6.3-astra", name: "GPT-6.3 Astra", effort: "high" },
  reader: {
    label: "Classification & extraction",
    provider: "codex",
    model: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    effort: "low",
  },
  maths: {
    label: "Maths transcription",
    provider: "codex",
    model: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    effort: "medium",
  },
  writer: { label: "Study page writing", provider: "claude", model: "claude-opus-5-5", name: "Opus 5.5", effort: "high" },
  reviewer: {
    label: "Verification",
    provider: "antigravity",
    model: "gemini-4-neon",
    name: "Gemini 4 Neon",
    effort: "medium",
  },
} as const;
/** A single Sources run, including its plan approval and any later writing pass. */
export interface RunOutputs {
  /** The lesson notebook. Activities retain their original wire key, practice. */
  lesson: boolean;
  overview: boolean;
  practice: boolean;
}

export const allOutputs: RunOutputs = { lesson: true, overview: true, practice: true };

/** Share the activity planner's text budget across the whole week, including late sections. */
export const activityExcerptLength = (count: number) => Math.max(1, Math.min(1800, Math.floor(43_200 / count)));

export function activitiesOnly(value?: RunOutputs) {
  return !!value?.practice && !value.lesson && !value.overview;
}

export function runOutputs(value: RunOutputs = allOutputs): RunOutputs {
  if (!value || typeof value.lesson !== "boolean" || typeof value.overview !== "boolean" ||
      typeof value.practice !== "boolean" || (!value.lesson && !value.overview && !value.practice))
    throw new Error("Choose Overview, Notebooks or Activities.");
  return { lesson: value.lesson, overview: value.overview, practice: value.practice };
}

export type Role = keyof typeof roleDefaults;
export const roles = Object.keys(roleDefaults) as Role[];
export type RoleSetting = { model?: string; effort?: string; fallback?: string; fallbackEffort?: string; backups?: { model?: string; effort?: string }[] };
export type RoleSettings = Partial<Record<Role, RoleSetting>>;
export const roleFor = (phase?: RunPhase): Role => {
  switch (phase) {
    case "concepts":
    case "plan":
    case "coverage":
      return "planner";
    case "assign":
    case "breakdown":
    case "outline":
    case "clips":
      return "reader";
    case "maths":
      return "maths";
    case "check":
    case "judge":
      return "reviewer";
    default:
      return "writer";
  }
};
export type Use = "read" | "reserve" | "skip";
export type Workflow = {
  mode: "manual" | "assisted" | "auto";
  useRoles: boolean;
  roles: RoleSettings;
  escalate: boolean;
  rounds: number;
  instructions: string;
  strategy: string;
  criteria: string[];
  locked: boolean;
};
export const defaultWorkflow: Workflow = {
  mode: "auto",
  useRoles: false,
  roles: {},
  escalate: true,
  rounds: 1,
  instructions: "",
  strategy: "",
  criteria: [],
  locked: false,
};
export interface Decision {
  id: string;
  path: string;
  fingerprint: string;
  pages?: string;
  week: number;
  use: Use;
  reason: string;
  estimate?: number;
}
export interface SourceProposal {
  strategy: string;
  criteria: string[];
  files: Decision[];
}
export interface Gap {
  topic: string;
  missing: string;
}
export interface Coverage {
  gaps: Gap[];
  rounds: number;
  added: string[];
  reason: string;
}
export type TeachingMode = "learning" | "balanced" | "faithful";
export interface LearningOptions {
  teaching?: TeachingMode;
  reservePercent?: number;
}
export interface Planning {
  /** All admitted files are required. There is no discretionary reading budget. */
  requireAll?: boolean;
  locked?: boolean;
  instructions: string;
  strategy: string;
  criteria: string[];
  rounds: number;
  approved?: SourceProposal;
}
export type RoleModel = { id: string; label: string; effortOptions: string[] };
export function defaultModel(role: Role, models: RoleModel[]) {
  const { provider, model } = roleDefaults[role];
  return models.find((m) => m.id.startsWith(provider + ":") && m.id.endsWith(":" + model));
}

// Optional overrides. Omission preserves conservative automatic choices.
export interface QualitySettings {
  separateFiles?: boolean;
  disablePageReuse?: boolean;
  wholeMathsPages?: boolean;
  holdWeak?: boolean;
  keepDuplicates?: boolean;
  includeRecordings?: boolean;
  allowUncertain?: boolean;
}
