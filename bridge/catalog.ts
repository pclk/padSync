// What this Mac can run: the Claude Code logins, every named Codex home (~/.codex_personal,
// ~/.codex_work, …), and Antigravity profiles (~/.gemini_personal, ~/.gemini_work, …), each with
// its models. The bridge sends this to padSync so the model picker shows real choices, and maps a
// job's `account` back to its local profile. Only labels, model metadata and the account email/plan
// are read; tokens never leave auth.json.

import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ANTIGRAVITY_PERSONAL_FALLBACK, ANTIGRAVITY_WORK_FALLBACK, EFFORTS, modelEfforts } from "./model-efforts.ts";
import type { Agent } from "./lib.ts";

const execFileAsync = promisify(execFile);

export interface CatalogModel {
  id: string;
  label: string;
  description?: string;
  badge?: string;
  /** Older or less common: shown under "More models". */
  more?: boolean;
  efforts: string[];
  defaultEffort?: string;
  contextWindow?: number;
}

export interface CatalogAccount {
  /** Profile name without the leading dot, such as "claude_work" or "codex". */
  id: string;
  agent: Agent;
  label: string;
  /** e.g. "you@example.com · Plus" */
  detail?: string;
  defaultModel?: string;
  defaultEffort?: string;
  models: CatalogModel[];
}

export interface Catalog {
  accounts: CatalogAccount[];
  /** account id → CODEX_HOME. Stays on this Mac. */
  homes: Record<string, string>;
  claudeWorkHome?: string;
  /** account id → GEMINI_HOME for Antigravity. Stays on this Mac. */
  antigravityHomes?: Record<string, string>;
}

export const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const MAX_MODELS = 40;

type Json = Record<string, unknown>;
const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
function levels(value: unknown, agent: Agent) {
  if (!Array.isArray(value)) return undefined;
  const known = value.map(e => typeof e === "string" ? e : e?.effort ?? e?.id)
    .filter((level): level is string => EFFORTS[agent].includes(level));
  return known.length || !value.length ? known : undefined;
}
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/;

async function readJson(path: string): Promise<Json | null> {
  try {
    const v = JSON.parse(await readFile(path, "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** Email and plan from the id token's claims (the payload only; nothing is verified or kept). */
export function accountDetail(auth: Json | null): string | undefined {
  const idToken = (auth?.tokens as Json | undefined)?.id_token;
  if (typeof idToken !== "string") return auth?.OPENAI_API_KEY ? "API key" : undefined;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Json;
    const plan = str((claims["https://api.openai.com/auth"] as Json | undefined)?.chatgpt_plan_type, 40);
    return [str(claims.email, 120), plan && plan[0].toUpperCase() + plan.slice(1)].filter(Boolean).join(" · ") || undefined;
  } catch {
    return undefined;
  }
}

/** `model = "…"` and `model_reasoning_effort = "…"` from the top of config.toml (before any table). */
export function codexDefaults(toml: string) {
  const top = toml.split(/^\s*\[/m)[0];
  const get = (key: string) => top.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m"))?.[1];
  return { model: get("model"), effort: get("model_reasoning_effort") };
}

export function codexModels(cache: Json | null): CatalogModel[] {
  const list = Array.isArray(cache?.models) ? (cache.models as Json[]) : [];
  return list
    .filter((m) => m && m.visibility === "list" && typeof m.slug === "string" && MODEL_RE.test(m.slug))
    .sort((a, b) => Number(a.priority ?? 99) - Number(b.priority ?? 99))
    .slice(0, MAX_MODELS)
    .map((m) => {
      const description = str(m.description);
      return {
        id: m.slug as string,
        label: str(m.display_name, 60) ?? (m.slug as string),
        description,
        more: /^(legacy|previous)/i.test(description ?? ""),
        ...modelEfforts("codex", m.slug as string, levels(m.supported_reasoning_levels, "codex"), str(m.default_reasoning_level, 20)),
        contextWindow: typeof m.context_window === "number" ? m.context_window : undefined,
      };
    });
}

type ClaudeModel = Json & { id: string; runtime?: Json; thinking?: Json };

function claudeLevels(model: ClaudeModel) {
  if (model.thinking?.type === "none") return [];
  const runtime = levels(model.runtime?.effort_levels, "claude");
  if (runtime?.length) return runtime;
  return levels(model.thinking?.effort_options, "claude") ?? runtime;
}

/** Claude Code can write an index and a detailed catalog with identical timestamps.
 * Keep the newest CLI roster and order. Look up details only for its exact IDs in
 * this login, so older snapshots can supply missing metadata but never retired models. */
export function claudeModels(files: Json[]): CatalogModel[] {
  const catalogs = files.flatMap(file => {
    const catalog = file.catalog as Json | undefined;
    const rows = (catalog?.config as Json | undefined)?.models;
    if (!Array.isArray(rows)) return [];
    const models = rows.filter((m): m is ClaudeModel => typeof m?.id === "string" && MODEL_RE.test(m.id));
    if (!models.length) return [];
    return [{ cli: catalog?.surface === "cc", at: Number(file.fetchedAt) || 0, models }];
  }).sort((a, b) => Number(b.cli) - Number(a.cli) || b.at - a.at);
  const latest = catalogs[0];
  if (!latest) return [];
  const details = new Map<string, ClaudeModel[]>();
  for (const catalog of catalogs) {
    if (catalog.cli !== latest.cli) continue;
    for (const model of catalog.models) {
      const entries = details.get(model.id) ?? [];
      entries.push(model);
      details.set(model.id, entries);
    }
  }
  return latest.models.slice(0, MAX_MODELS).map(({ id, section }) => {
    const entries = details.get(id)!;
    const model = entries.find(m => m.name || m.runtime || m.thinking) ?? entries[0];
    const supported = entries.map(claudeLevels).find(value => value !== undefined);
    const runtime = entries.find(m => m.runtime)?.runtime;
    const preferred = entries.map(m => str(m.runtime?.default_effort, 20)).find(Boolean);
    return {
      id,
      label: str(model.name, 60) ?? id,
      description: str(model.description),
      badge: str((model.badge as Json | undefined)?.message, 60),
      more: section !== "main",
      ...modelEfforts("claude", id, supported, preferred),
      contextWindow: typeof runtime?.max_input_tokens === "number" ? runtime.max_input_tokens : undefined,
    };
  });
}

/** Shipped choices for when Claude Code has no cached catalog yet. */
const CLAUDE_FALLBACK: CatalogModel[] = [
  { id: "opus", label: "Opus", description: "For complex work and everyday tasks", efforts: EFFORTS.claude },
  { id: "sonnet", label: "Sonnet", description: "Most efficient for simpler tasks", efforts: EFFORTS.claude },
  { id: "fable", label: "Fable", description: "For your toughest challenges", efforts: EFFORTS.claude },
  { id: "haiku", label: "Haiku", description: "Fastest for quick answers", efforts: EFFORTS.claude },
];

function codexLabel(id: string) {
  const name = id.replace(/^codex_?/, "").replace(/[_-]+/g, " ").trim();
  return `Codex · ${name ? name[0].toUpperCase() + name.slice(1) : "Default"}`;
}

function antigravityLabel(id: string) {
  const name = id.replace(/^antigravity_?/, "").replace(/[_-]+/g, " ").trim();
  return `Antigravity · ${name ? name[0].toUpperCase() + name.slice(1) : "Personal"}`;
}

/** Parses `agy models` stdout into CatalogModels, grouping per-effort variants (e.g. -low/-medium/-high). */
export function parseAgyModels(output: string): CatalogModel[] {
  const byId = new Map<string, CatalogModel>();
  const effortOrder = (a: string, b: string) => EFFORTS.antigravity.indexOf(a) - EFFORTS.antigravity.indexOf(b);
  for (const raw of output.split(/\n/)) {
    // agy writes a carriage-return spinner before the first model line.
    const line = (raw.split("\r").pop() ?? "").trim();
    if (!line || /^(available|models|error:|usage:|fetching|─|-+$|id\s)/i.test(line)) continue;
    const parts = line.split(/\s{2,}|\t|\s+-\s+/).map((p) => p.trim()).filter(Boolean);
    const fullId = parts[0]?.replace(/^[*•]\s*/, "");
    if (!fullId || !MODEL_RE.test(fullId)) continue;
    const rawLabel = str(parts[1], 60) ?? fullId;
    const description = str(parts.slice(2).join(" · "), 200);
    const variant = fullId.match(/^(.+)-(low|medium|high|xhigh|max)$/);
    const id = variant ? variant[1] : fullId;
    const effort = variant ? variant[2] : undefined;
    const label = variant ? rawLabel.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, "").trim() || id : rawLabel;
    const existing = byId.get(id);
    if (existing) {
      if (effort && !existing.efforts.includes(effort)) {
        existing.efforts = [...existing.efforts, effort].sort(effortOrder);
      }
      continue;
    }
    if (byId.size >= MAX_MODELS) break;
    byId.set(id, {
      id,
      label,
      ...(description ? { description } : {}),
      efforts: effort ? [effort] : [],
    });
  }
  // A standalone entry with no variants is a fixed model. The first variant
  // printed by agy isn't necessarily the provider's default.
  return [...byId.values()].map(model => ({
    ...model,
    ...modelEfforts("antigravity", model.id, model.efforts),
  }));
}

/** Named ~/.codex_<name> folders that hold a login (~/.codex default, backups and half-set-up ones are skipped). */
export async function codexHomes(home: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const names = await readdir(home).catch(() => [] as string[]);
  for (const name of names.sort()) {
    if (!/^\.codex_[A-Za-z0-9_-]+$/.test(name) || /_backup$/i.test(name)) continue;
    const dir = join(home, name);
    if (!(await stat(join(dir, "auth.json")).catch(() => null))?.isFile()) continue;
    out[name.slice(1)] = dir;
  }
  for (const [id, dir] of Object.entries(extra)) if (ACCOUNT_RE.test(id) && typeof dir === "string") out[id] = dir;
  return out;
}

/** ~/.gemini_<name> folders for Antigravity profiles, plus explicit entries from bridge.json. */
export async function antigravityHomes(home: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const names = await readdir(home).catch(() => [] as string[]);
  for (const name of names.sort()) {
    if (!/^\.gemini_[A-Za-z0-9_-]+$/.test(name) || /_backup$/i.test(name)) continue;
    const dir = join(home, name);
    if (!(await stat(dir).catch(() => null))?.isDirectory()) continue;
    const suffix = name.slice(".gemini_".length);
    const id = `antigravity_${suffix}`;
    if (ACCOUNT_RE.test(id)) out[id] = dir;
  }
  for (const [id, dir] of Object.entries(extra)) if (ACCOUNT_RE.test(id) && typeof dir === "string") out[id] = dir;
  return out;
}

async function probeAgyModels(bin: string, dir: string): Promise<CatalogModel[]> {
  try {
    const { stdout } = await execFileAsync(bin, ["models"], {
      timeout: 8000,
      env: { ...process.env, GEMINI_HOME: dir },
    });
    return parseAgyModels(stdout);
  } catch {
    return [];
  }
}

/**
 * Each Antigravity login's models, by account id. `agy models` asks over the network and takes about
 * 4 s (8 s at most), so the logins are asked side by side, and the bridge never makes a job wait for
 * it. A login that gave no answer is left out.
 */
export async function probeAntigravity(homes: Record<string, string>, bin = "agy"): Promise<Record<string, CatalogModel[]>> {
  const found = await Promise.all(Object.entries(homes).map(async ([id, dir]) => [id, await probeAgyModels(bin, dir)] as const));
  return Object.fromEntries(found.filter(([, models]) => models.length));
}

/** Reads local files, plus `agy models` unless `antigravityModels` (an earlier probeAntigravity) is given. */
export async function discoverCatalog(opts: {
  home?: string;
  agents: Agent[];
  codexHomes?: Record<string, string>;
  antigravityHomes?: Record<string, string>;
  antigravityBin?: string;
  antigravityModels?: Record<string, CatalogModel[]>;
}): Promise<Catalog> {
  const home = opts.home ?? homedir();
  const accounts: CatalogAccount[] = [];
  let claudeWorkHome: string | undefined;
  if (opts.agents.includes("claude")) {
    for (const work of [false, true]) {
      const profile = join(home, work ? ".claude_work" : ".claude");
      if (work) {
        if (!(await stat(join(profile, ".claude.json")).catch(() => null))?.isFile()) continue;
        claudeWorkHome = profile;
      }
      const dir = join(profile, "cache", "model-catalog");
      const files = (await Promise.all((await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).map((f) => readJson(join(dir, f))))).filter((f): f is Json => !!f);
      const settings = await readJson(join(profile, "settings.json"));
      const oauth = (await readJson(join(work ? profile : home, ".claude.json")))?.oauthAccount as Json | undefined;
      const models = claudeModels(files);
      accounts.push({
        id: work ? "claude_work" : "claude",
        agent: "claude",
        label: work ? "Claude · Work" : "Claude · Personal",
        detail: str(oauth?.emailAddress, 120),
        defaultModel: str(settings?.model, 80),
        models: models.length ? models : CLAUDE_FALLBACK,
      });
    }
  }
  const homes = opts.agents.includes("codex") ? await codexHomes(home, opts.codexHomes) : {};
  for (const [id, dir] of Object.entries(homes)) {
    const toml = await readFile(join(dir, "config.toml"), "utf8").catch(() => "");
    const defaults = codexDefaults(toml);
    accounts.push({
      id,
      agent: "codex",
      label: codexLabel(id),
      detail: accountDetail(await readJson(join(dir, "auth.json"))),
      defaultModel: defaults.model,
      defaultEffort: defaults.effort,
      models: codexModels(await readJson(join(dir, "models_cache.json"))),
    });
  }
  const agHomes = opts.agents.includes("antigravity") ? await antigravityHomes(home, opts.antigravityHomes) : {};
  if (opts.agents.includes("antigravity")) {
    const agIds = Array.from(new Set(["antigravity_personal", "antigravity_work", ...Object.keys(agHomes)]));
    const known = opts.antigravityModels ?? (await probeAntigravity(agHomes, opts.antigravityBin));
    for (const id of agIds) {
      const live = agHomes[id] ? known[id] ?? [] : [];
      const fallback = id === "antigravity_work" ? ANTIGRAVITY_WORK_FALLBACK : ANTIGRAVITY_PERSONAL_FALLBACK;
      accounts.push({
        id,
        agent: "antigravity",
        label: antigravityLabel(id),
        models: live.length ? live : fallback,
      });
    }
  }
  return { accounts, homes, claudeWorkHome, ...(opts.agents.includes("antigravity") ? { antigravityHomes: agHomes } : {}) };
}
