// How much of a login's plan is left, window by window, as the student and the lead model should
// read it (docs/developer/09-chat-and-voice.md). A login at its limit can't run until its fullest window starts over:
// a 5-hour window that resets in 3 hours doesn't help while the week is used up, so every window
// then shows 0% left until the week resets (as Claude Code and Codex themselves report it).
// No imports: the app uses this file as it is (src/lib/account-usage.ts), like speech-text.ts.

export interface WindowReading {
  id: string;
  label: string;
  usedPercent: number;
  windowMins?: number;
  resetsAt?: number;
}

export interface UsageReading {
  windows: WindowReading[];
  limited?: boolean;
}

export interface EffectiveWindow extends WindowReading {
  /** 0–100, what can still be used before this window (or the limit holding it) starts over. */
  leftPercent: number;
  /** When this window is usable again, if it's blocked: its own reset or the limiting window's. */
  usableAt?: number;
}

/**
 * A window with this much used counts as full: 2% of a week is a few minutes' work, so a login with
 * its 5 hours back but 99% of its week used is, in practice, blocked until the week resets (as T3
 * shows it).
 */
export const FULL_PERCENT = 98;
const FULL = FULL_PERCENT;

/** The login can't run now: refused, or a window is (as good as) used up. */
export const atLimit = (u: UsageReading) => !!u.limited || u.windows.some((w) => w.usedPercent >= FULL);

/** When a login at its limit can run again: when the last of its full windows resets. Undefined when it isn't at its limit. */
export function blockedUntil(u: UsageReading): number | undefined {
  if (!atLimit(u)) return undefined;
  const full = u.windows.filter((w) => w.usedPercent >= FULL);
  const from = full.length ? full : u.windows;
  const resets = from.map((w) => w.resetsAt ?? 0).filter((t) => t > 0);
  return resets.length ? Math.max(...resets) : undefined;
}

/** A reserve is advisory between invocations. Unknown or expired reset
 * times must not leave a login parked forever. Respect model-specific windows. */
export function reserveUntil(reading:UsageReading|undefined, percent:number, model="", now=Date.now()) {
  if(!reading || !Number.isFinite(percent) || percent<0 || percent>50)return 0;
  let until=0;
  for(const w of reading.windows){
    const family=/_(opus|sonnet)$/.exec(w.id)?.[1];
    if(family && !model.toLowerCase().includes(family))continue;
    if(w.usedPercent>=100-percent && w.resetsAt && w.resetsAt>now)until=Math.max(until,w.resetsAt);
  }
  return until;
}

/** How much each window has left. A blocked login has no available capacity. */
export function effectiveWindows(u: UsageReading): EffectiveWindow[] {
  const until = blockedUntil(u);
  const blocked = atLimit(u);
  return u.windows.map((w) => {
    if (!blocked) return { ...w, leftPercent: Math.max(0, 100 - w.usedPercent) };
    return { ...w, leftPercent: 0, ...(until || w.resetsAt ? { usableAt: Math.max(until ?? 0, w.resetsAt ?? 0) } : {}) };
  });
}

/** The least left of any window: how much the login can do now (0 at its limit). */
export function leftNow(u: UsageReading): number {
  const ws = effectiveWindows(u);
  return ws.length ? Math.min(...ws.map((w) => w.leftPercent)) : 100;
}

/** A spoken turn needs at least this share of a login's plan left (bridge/voice-pool.ts). */
export const MIN_LEFT_PERCENT_FOR_VOICE = 1;
