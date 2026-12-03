"use client";
import { useEffect, useState } from "react";
import * as api from "./chat-api";
import type { AccountUsage, UsageWindow } from "./chat-types";
import { readStored, writeStored } from "./chat-ui";

// How much of each Claude and Codex login's plan is used, as the Mac last read it (bridge/usage.ts).
// One copy for the whole page, renewed every minute while something shows it; kept in localStorage
// so Settings and the model picker show the last numbers at once. Antigravity has none.

const KEY = "padsync.chat.usage";
const POLL_MS = 60_000;

let cache: AccountUsage[] = readStored<AccountUsage[]>(KEY, []);
const listeners = new Set<(u: AccountUsage[]) => void>();
let timer: ReturnType<typeof setInterval> | null = null;

async function load() {
  try {
    const { accounts } = await api.getUsage();
    cache = accounts;
    writeStored(KEY, accounts);
    for (const l of listeners) l(accounts);
  } catch {}
}

/** Every login's latest reading; renewed every minute while a component uses it. */
export function useAccountUsage(): AccountUsage[] {
  const [usage, setUsage] = useState(cache);
  useEffect(() => {
    listeners.add(setUsage);
    if (listeners.size === 1) {
      void load();
      timer = setInterval(() => void load(), POLL_MS);
    }
    return () => {
      listeners.delete(setUsage);
      if (!listeners.size && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return usage;
}

/** The fullest of a login's windows (100 when it's refused), or undefined with no reading. */
export function peakPercent(u: AccountUsage | undefined): number | undefined {
  if (!u) return undefined;
  if (u.limited) return 100;
  return u.windows.reduce((m, w) => Math.max(m, w.usedPercent), 0);
}

/** "ok" under 70%, "high" under 90%, then "full". */
export const usageTone = (pct: number | undefined) => (pct === undefined ? "none" : pct >= 90 ? "full" : pct >= 70 ? "high" : "ok");

/** "in 3h 20m", "in 2d 4h", "now". */
export function resetsIn(at: number | undefined, now = Date.now()): string {
  if (!at) return "";
  const mins = Math.round((at - now) / 60_000);
  if (mins <= 0) return "now";
  if (mins < 60) return `in ${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `in ${h}h${mins % 60 ? ` ${mins % 60}m` : ""}`;
  return `in ${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}

/** A window's short name for tight spaces: "5h", "wk". */
export const shortWindow = (w: UsageWindow) =>
  w.windowMins === 300 ? "5h" : w.windowMins === 10_080 ? (w.id.includes("opus") ? "Opus wk" : w.id.includes("sonnet") ? "Sonnet wk" : "wk") : w.label;

/** "12 min ago" for a reading's age. */
export function readingAge(at: number, now = Date.now()): string {
  const mins = Math.round((now - at) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)} days ago`;
}
