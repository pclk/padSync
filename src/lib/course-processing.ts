import type { CatalogAccount, DisabledModels } from "./chat-types";
import { chooseModel, filterEnabledAccounts, modelChoice, type ModelChoice } from "./chat-ui";

export const PRESETS = {
  saver: { label: "Saver", commentary: false, plainFirst: false, smallParts: false, fullBooks: false },
  moderate: { label: "Moderate", commentary: true, plainFirst: false, smallParts: false, fullBooks: false },
  high: { label: "High-performance", commentary: true, plainFirst: false, smallParts: true, fullBooks: true },
};

export type Preset = keyof typeof PRESETS;
export const PDF_MATHS_LIMITS = [0, 6, 24, 60, 120];
export const BOOK_FOLDER = /(?:^|\/)(?:text ?books?|books?|readings?|references?)\//i;
export const bookPdf = (path: string) => /\.pdf$/i.test(path) && BOOK_FOLDER.test(path);
export type Processing = Omit<(typeof PRESETS)[Preset], "label"> & {
  model?: ModelChoice;
  fallbacks?: ModelChoice[];
  holdScans?: boolean;
  excludeBookPdfs?: boolean;
  maxMathsPages?: number;
};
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
    holdScans: custom?.holdScans === true,
    excludeBookPdfs: custom?.excludeBookPdfs === true,
    maxMathsPages: custom?.maxMathsPages,
    model: custom?.model,
    fallbacks: custom?.fallbacks,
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

// Effort changes how a model runs, not which login/model quota it draws on.
export function modelKey(choice: ModelChoice) {
  return JSON.stringify([choice.agent, choice.options.account ?? choice.agent, choice.options.model]);
}

export interface FallbackEdit {
  action: "add" | "remove" | "up" | "down" | "effort";
  index?: number;
  account?: string;
  model?: string;
  effort?: string;
}

export function editFallbacks(list: ModelChoice[], primary: ModelChoice, edit: FallbackEdit, enabled: CatalogAccount[]) {
  const next = [...list];
  const i = edit.index ?? -1;
  if (edit.action === "add") {
    const account = enabled.find(a => a.id === edit.account);
    const model = account?.models.find(m => m.id === edit.model);
    if (!account || !model) throw new Error("That fallback model is unavailable.");
    const choice = modelChoice(chooseModel({}, account, model));
    if (![primary, ...next].some(c => modelKey(c) === modelKey(choice))) next.push(choice);
  } else if (Number.isInteger(i) && next[i]) {
    if (edit.action === "remove") next.splice(i, 1);
    else if (edit.action === "effort") {
      const c = next[i];
      const account = enabled.find(a => a.id === (c.options.account ?? c.agent) && a.agent === c.agent);
      const model = account?.models.find(m => m.id === c.options.model);
      if (!account || !model || (edit.effort && !model.efforts.includes(edit.effort))) throw new Error("Unsupported fallback effort.");
      next[i] = modelChoice(chooseModel({ effort: edit.effort }, account, model));
    } else {
      const to = edit.action === "up" ? i - 1 : i + 1;
      if (next[to]) [next[i], next[to]] = [next[to], next[i]];
    }
  }
  return next;
}
