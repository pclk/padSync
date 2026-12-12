import type { CatalogAccount, DisabledModels } from "./chat-types";
import { chooseModel, filterEnabledAccounts, type ModelChoice } from "./chat-ui";

export const PRESETS = {
  saver: { label: "Saver", commentary: false, plainFirst: false, smallParts: false, fullBooks: false },
  moderate: { label: "Moderate", commentary: true, plainFirst: true, smallParts: false, fullBooks: false },
  high: { label: "High-performance", commentary: true, plainFirst: false, smallParts: true, fullBooks: true },
};

export type Preset = keyof typeof PRESETS;
export type Processing = Omit<(typeof PRESETS)[Preset], "label"> & { model?: ModelChoice };
export interface ProcessingPreferences {
  selected: Preset;
  overrides: Partial<Record<Preset, Partial<Processing>>>;
}
export const DEFAULT_PROCESSING: ProcessingPreferences = { selected: "moderate", overrides: {} };

export function processingFor(prefs: ProcessingPreferences, preset = prefs.selected): Processing {
  const base = PRESETS[preset] ?? PRESETS.moderate;
  const custom = prefs.overrides?.[preset];
  const commentary = custom?.commentary ?? base.commentary;
  return {
    commentary,
    plainFirst: commentary && (custom?.plainFirst ?? base.plainFirst),
    smallParts: custom?.smallParts ?? base.smallParts,
    fullBooks: custom?.fullBooks ?? base.fullBooks,
    model: custom?.model,
  };
}

// Suggestions are opt-in. Prefer the current login when it offers the model.
const SUGGESTIONS = {
  saver: ["claude", "claude-haiku-5-5", "low"],
  moderate: ["claude", "claude-sonnet-5-5", "medium"],
  high: ["codex", "gpt-6.3-astra", "high"],
} as const;

export function suggestedProcessingModel(preset: Preset, accounts: CatalogAccount[], disabled: DisabledModels, preferred?: string) {
  const [agent, id, effort] = SUGGESTIONS[preset];
  const eligible = filterEnabledAccounts(accounts, disabled).filter((a) => a.agent === agent &&
    a.models.some((m) => m.id === id && m.efforts.includes(effort)));
  const account = eligible.find((a) => a.id === preferred) ?? eligible.find((a) => a.id === agent) ?? eligible[0];
  if (!account) return;
  return chooseModel({ effort }, account, { id, efforts: [effort] });
}
