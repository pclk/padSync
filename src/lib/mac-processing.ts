import { modelChoiceFor, roleModel, singleModel, type CourseModels } from "./course-models";
import { atLimit, blockedUntil, effectiveWindows, readingAge, resetsIn } from "./account-usage";
import * as api from "./chat-api";
import { BUILTIN_PRICES, formatUsd, priceFor } from "./chat-cost";
import type { AccountUsage, CatalogAccount, DisabledModels } from "./chat-types";
import { chooseModel, describeModel, EFFORTS, fallbackCatalog, filterEnabledAccounts, modelChoice, readStored, writeStored } from "./chat-ui";
import type { RunRecord } from "./course-jobs";
import { editFallbacks, modelKey, type FallbackEdit, PDF_MATHS_LIMITS, PRESETS, processingFor, type Preset, type ProcessingPreferences } from "./course-processing";
import { estimateRun } from "./pipeline-estimate";
import { taskModel } from "./task-models";
import type { CourseConcept, SourceEntity } from "./types";

// The native sheet has no mounted web picker. Read the same endpoints once per
// review session, keeping edits and file selection local even on a slow connection.
async function available<T>(request: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request.catch(() => undefined), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 2500);
    })]);
  } finally { clearTimeout(timer); }
}

async function loadCatalog() {
  const [catalog, preferences, usage, pricing] = await Promise.all([
    available(api.getCatalog()), available(api.getPrefs()), available(api.getUsage()), available(api.getPricing()),
  ]);
  const prefs = preferences?.prefs;
  if (prefs) {
    if (prefs["chat.defaultModel"] !== undefined) writeStored("padsync.chat.defaultModel", prefs["chat.defaultModel"]);
    writeStored("padsync.chat.disabledModels", prefs["chat.disabledModels"] ?? {});
  }
  const disabled = readStored<DisabledModels>("padsync.chat.disabledModels", {});
  const fallback = !catalog?.accounts?.length;
  const accounts = catalog?.accounts?.length ? catalog.accounts : fallbackCatalog();
  const readings = usage?.accounts ?? readStored<AccountUsage[]>("padsync.chat.usage", []);
  const enabled = filterEnabledAccounts(accounts, disabled);
  return { accounts, enabled, disabled, fallback, readings, prices: pricing?.prices ?? BUILTIN_PRICES };
}

type Catalog = Awaited<ReturnType<typeof loadCatalog>>;
let cache: { at: number; value: Promise<Catalog> } | undefined;
export function processingCatalog(refresh = false) {
  if (refresh || !cache || Date.now() - cache.at > 60_000) cache = { at: Date.now(), value: loadCatalog() };
  return cache.value;
}

export interface ProcessingChange {
  fallback?: FallbackEdit;
  account?: string;
  model?: string;
  customId?: boolean;
  effort?: string;
  option?: "commentary" | "plainFirst" | "smallParts" | "fullBooks" | "holdScans" | "excludeBookPdfs";
  maxMathsPages?: number;
  enabled?: boolean;
  reset?: boolean;
  pipeline?: boolean;
}

export function configureProcessing(prefs: ProcessingPreferences, preset: Preset, change: ProcessingChange, catalog: Catalog) {
  const overrides = { ...prefs.overrides };
  const custom = { ...overrides[preset] };
  const choice = custom.model ?? taskModel("pipeline");
  const current = describeModel(catalog.accounts, choice);
  if (change.reset) delete overrides[preset];
  else if (Object.keys(change).length) {
    if (change.fallback) {
      custom.fallbacks = editFallbacks(custom.fallbacks ?? [], choice, change.fallback, catalog.enabled);
    } else if (change.pipeline) delete custom.model;
    else if (change.account && change.model) {
      const account = catalog.enabled.find(a => a.id === change.account);
      const model = account?.models.find(m => m.id === change.model);
      const other = change.customId && /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/.test(change.model)
        && !catalog.disabled[change.account]?.includes(change.model);
      if (!account || (!model && !other)) throw new Error("That model is unavailable. Check its ID or reload your logins.");
      custom.model = modelChoice(chooseModel(choice.options, account, model ?? { id: change.model }));
    } else if (change.effort !== undefined) {
      const efforts = current.model?.efforts ?? EFFORTS[choice.agent];
      if (change.effort && !efforts.includes(change.effort)) throw new Error("Unsupported reasoning effort.");
      custom.model = modelChoice({ agent: choice.agent, options: { ...choice.options, effort: change.effort || undefined } });
    } else if (change.maxMathsPages !== undefined) {
      if (change.maxMathsPages === -1) delete custom.maxMathsPages;
      else if (PDF_MATHS_LIMITS.includes(change.maxMathsPages)) custom.maxMathsPages = change.maxMathsPages;
      else throw new Error("Unsupported maths page limit.");
    } else if (change.option && ["commentary", "plainFirst", "smallParts", "fullBooks", "holdScans", "excludeBookPdfs"].includes(change.option) && typeof change.enabled === "boolean") {
      custom[change.option] = change.enabled;
    } else throw new Error("Unknown processing setting.");
    if (custom.fallbacks) {
      const primary = custom.model ?? taskModel("pipeline");
      custom.fallbacks = custom.fallbacks.filter(f => modelKey(f) !== modelKey(primary));
      if (!custom.fallbacks.length) delete custom.fallbacks;
    }
    if (Object.keys(custom).length) overrides[preset] = custom;
    else delete overrides[preset];
  }
  return { selected: preset, overrides };
}

function quota(account: CatalogAccount, readings: AccountUsage[]) {
  const reading = readings.find(r => r.account === account.id && r.agent === account.agent);
  if (!reading) return "No quota reading";
  if (atLimit(reading)) return "At limit · usable again " + resetsIn(blockedUntil(reading));
  const tight = effectiveWindows(reading).sort((a, b) => a.leftPercent - b.leftPercent)[0];
  return tight ? `${Math.round(tight.leftPercent)}% left · ${tight.label} · read ${readingAge(reading.at)}` : "No quota reading";
}

export function liveModels(catalog: Catalog) {
  return catalog.enabled.flatMap(a => a.models.map(m => ({
    id: [a.agent, a.id, m.id].join(":"),
    label: m.label + " (" + a.label + ")", name: m.label, account: a.label,
    effortOptions: m.efforts,
    defaultEffort: m.defaultEffort,
    quota: quota(a, catalog.readings),
  })));
}

/** A run's "model id · login id" in the model picker's words, with the login only when that AI has several (P-06).
 *  Only for the screen: the run's details, and the devices that match it to an account, keep the ids. */
export function runModelName(models: { id: string; name: string; account: string }[], run?: string) {
  const [model, login] = run?.split(" · ") ?? [];
  const found = models.find(m => m.id.endsWith(":" + login + ":" + model));
  if (!found) return run;
  const agent = found.id.split(":")[0] + ":";
  const logins = new Set(models.filter(m => m.id.startsWith(agent)).map(m => m.account));
  return logins.size > 1 ? found.name + " · " + found.account.split("·").at(-1)!.trim() : found.name;
}

export function processingReview(catalog: Catalog, prefs: ProcessingPreferences, sources: SourceEntity[], concepts: CourseConcept[], runs: RunRecord[], faithful: boolean, route: CourseModels) {
  const accounts = catalog.enabled.map(a => ({
    id: a.id, label: a.label, detail: a.detail, quota: quota(a, catalog.readings),
    models: a.models.map(m => ({ id: m.id, label: m.label })),
  }));
  const presets = (Object.keys(PRESETS) as Preset[]).map(id => {
    const config = processingFor(prefs, id);
    const primary = singleModel(route);
    const choice = roleModel("planner", route.roles.planner ?? route.base);
    const { account, model, label, effort } = describeModel(catalog.accounts, choice);
    const estimate = estimateRun(sources, concepts, { ...config, model: primary }, runs, !faithful);
    const price = primary && priceFor(catalog.prices, primary, account?.defaultModel);
    const costs = price && estimate.inputTokens.map((input, i) => formatUsd(input * price.input + estimate.outputTokens[i] * price.output));
    return {
      ...config,
      mathsLimits: faithful ? PDF_MATHS_LIMITS : [],
      fallbacks: route.fallbacks.flatMap(f => modelChoiceFor(f) ?? []).map(c => {
        const item = describeModel(catalog.enabled, c);
        return { label: item.label, model: c.options.model, account: c.options.account ?? c.agent,
          login: item.account?.label ?? c.options.account ?? c.agent, effort: c.options.effort ?? "",
          efforts: item.model?.efforts ?? [], available: !!item.model };
      }),
      id, label: PRESETS[id].label, model: label, account: account?.id ?? choice.options.account,
      modelId: model?.id ?? choice.options.model, effort: effort ?? "", efforts: model?.efforts ?? EFFORTS[choice.agent],
      custom: !!prefs.overrides[id], followsPipeline: !config.model, estimate,
      // Older Mac releases decode this as a required boolean.
      recommended: false,
      cost: costs ? [...new Set(costs)].join("–") : undefined,
    };
  });
  const recent = runs.filter(r => r.tokenUsage).map(r => ({
    id: r.jobId, kind: r.kind, at: r.at, usage: r.tokenUsage,
    model: [r.model && describeModel(catalog.accounts, r.model).label, ...(r.tokenUsage?.fallbackModels ?? [])].filter(Boolean).join(" → "), effort: r.model?.options.effort,
  }));
  return { selected: prefs.selected, presets, accounts, fallback: catalog.fallback, recent };
}
