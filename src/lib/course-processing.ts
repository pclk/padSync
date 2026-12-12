import type { ModelChoice } from "./chat-ui";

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
