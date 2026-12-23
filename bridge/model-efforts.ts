// Shared by the local CLI runner, the catalog API and the built-in picker.
export const EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max", "ultra"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
};

/** Built-in Antigravity models when `agy models` is unavailable or not yet signed in. */
export const ANTIGRAVITY_PERSONAL_FALLBACK = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
];
export const ANTIGRAVITY_WORK_FALLBACK = [
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
];

/** Omitted levels mean the provider gave us no metadata. An explicit empty
 * list means the model has no effort control. Auto leaves the choice to the CLI. */
export function modelEfforts(agent: keyof typeof EFFORTS, id: string, levels?: string[], defaultEffort?: string) {
  const allowed = EFFORTS[agent];
  const builtin = agent === "antigravity"
    ? [...ANTIGRAVITY_PERSONAL_FALLBACK, ...ANTIGRAVITY_WORK_FALLBACK].find(m => m.id === id)
    : undefined;
  const efforts = [...new Set((levels ?? builtin?.efforts ?? allowed).filter(level => allowed.includes(level)))];
  const preferred = defaultEffort ?? builtin?.defaultEffort;
  return { efforts, defaultEffort: preferred && efforts.includes(preferred) ? preferred : undefined };
}
