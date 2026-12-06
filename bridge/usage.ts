// How much of each Claude and Codex login's plan is used (docs/developer/09-chat-and-voice.md): the 5-hour and weekly
// windows with their reset times, for padSync's Settings and model picker and for the lead model
// of a harness run deciding where to send sub-agents. Antigravity exposes nothing, so it has none.
//
// Codex: `codex app-server`'s `account/rateLimits/read`, per CODEX_HOME. It reads the account's
// limits without running a model, so it costs nothing.
// Claude: every `claude -p --output-format stream-json` run prints a `rate_limit_event` with the
// windows' utilization; runAgent hands each line to `claudeRateLimit`. With no run for a while, a
// tiny probe run (Haiku, no tools) gets a fresh reading, at most every `usageProbeMins`.

import { spawn } from "node:child_process";

export interface UsageWindow {
  /** "five_hour", "seven_day", "seven_day_opus", or for Codex the window's length ("300m"). */
  id: string;
  label: string;
  /** 0–100. */
  usedPercent: number;
  windowMins?: number;
  /** Unix ms. */
  resetsAt?: number;
}

export interface AccountUsage {
  /** The catalog's account id ("claude", "claude_work", "codex_personal", …). */
  account: string;
  agent: "claude" | "codex";
  /** When this reading was taken (Unix ms). */
  at: number;
  windows: UsageWindow[];
  /** The login can't run now (Claude "rejected", Codex reached its limit). */
  limited?: boolean;
  plan?: string;
}

const WINDOW_LABELS: Record<string, string> = { five_hour: "5 hours", seven_day: "Week", seven_day_opus: "Week (Opus)", seven_day_sonnet: "Week (Sonnet)" };
const WINDOW_MINS: Record<string, number> = { five_hour: 300, seven_day: 10_080, seven_day_opus: 10_080, seven_day_sonnet: 10_080 };

const pct = (v: number) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));
const secs = (v: unknown) => (typeof v === "number" && v > 0 ? v * 1000 : undefined);

export function minutesLabel(mins: number): string {
  if (mins % 10_080 === 0) return mins === 10_080 ? "Week" : `${mins / 10_080} weeks`;
  if (mins % 1440 === 0) return mins === 1440 ? "Day" : `${mins / 1440} days`;
  if (mins % 60 === 0) return `${mins / 60} hours`;
  return `${mins} min`;
}

/** A Claude stream-json line's rate-limit reading, or null for any other line. */
export function claudeRateLimit(line: string, account: string, now = Date.now()): AccountUsage | null {
  if (!line.includes('"rate_limit_event"')) return null;
  let ev: { type?: string; rate_limit_info?: { status?: string; unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> } };
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  const info = ev?.type === "rate_limit_event" ? ev.rate_limit_info : undefined;
  const windows = Object.entries(info?.unifiedWindows ?? {})
    .filter(([, w]) => typeof w?.utilization === "number")
    .map(([id, w]): UsageWindow => ({
      id,
      label: WINDOW_LABELS[id] ?? id.replace(/_/g, " "),
      usedPercent: pct(w.utilization! * 100),
      ...(WINDOW_MINS[id] ? { windowMins: WINDOW_MINS[id] } : {}),
      ...(secs(w.resetsAt) ? { resetsAt: secs(w.resetsAt) } : {}),
    }))
    .sort((a, b) => (a.windowMins ?? 0) - (b.windowMins ?? 0));
  if (!info || !windows.length) return null;
  return { account, agent: "claude", at: now, windows, ...(info.status === "rejected" ? { limited: true } : {}) };
}

interface CodexWindow { usedPercent?: number; windowDurationMins?: number; resetsAt?: number }
interface CodexLimits { rateLimits?: { primary?: CodexWindow | null; secondary?: CodexWindow | null; planType?: string; rateLimitReachedType?: string | null }; ordinaryUsageAllowed?: boolean }

/** `account/rateLimits/read`'s result as a reading. */
export function codexUsage(result: CodexLimits, account: string, now = Date.now()): AccountUsage | null {
  const rl = result?.rateLimits;
  if (!rl) return null;
  const windows = [rl.primary, rl.secondary]
    .filter((w): w is CodexWindow => !!w && typeof w.usedPercent === "number")
    .map((w): UsageWindow => {
      const mins = typeof w.windowDurationMins === "number" && w.windowDurationMins > 0 ? w.windowDurationMins : undefined;
      return { id: mins ? `${mins}m` : "window", label: mins ? minutesLabel(mins) : "Limit", usedPercent: pct(w.usedPercent!), ...(mins ? { windowMins: mins } : {}), ...(secs(w.resetsAt) ? { resetsAt: secs(w.resetsAt) } : {}) };
    })
    .sort((a, b) => (a.windowMins ?? 0) - (b.windowMins ?? 0));
  const limited = result.ordinaryUsageAllowed === false || !!rl.rateLimitReachedType;
  return { account, agent: "codex", at: now, windows, ...(limited ? { limited } : {}), ...(rl.planType ? { plan: rl.planType } : {}) };
}

/** Asks a Codex home's app server for its limits (JSON-RPC over stdio), then stops it. */
export function readCodexLimits(opts: { bin?: string; home: string; account: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<AccountUsage | null> {
  return new Promise((resolve) => {
    const child = spawn(opts.bin ?? "codex", ["app-server"], { env: { ...(opts.env ?? process.env), CODEX_HOME: opts.home }, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let done = false;
    const finish = (u: AccountUsage | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      resolve(u);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 15_000);
    const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m: { id?: number; result?: unknown; error?: unknown };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (m.id === 2) finish(m.result ? codexUsage(m.result as CodexLimits, opts.account) : null);
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "padsync-bridge", version: "1" } } });
  });
}

/** A Claude run that does nothing but say OK: its stream carries the login's rate-limit reading. */
export function probeClaude(opts: { bin?: string; account: string; env: NodeJS.ProcessEnv; cwd: string; timeoutMs?: number }): Promise<AccountUsage | null> {
  return new Promise((resolve) => {
    const child = spawn(opts.bin ?? "claude", ["-p", "--output-format", "stream-json", "--verbose", "--model", "haiku", "--strict-mcp-config", "--tools", "", "--disable-slash-commands"], { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let got: AccountUsage | null = null;
    const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? 60_000);
    child.on("error", () => resolve(null));
    child.on("close", () => {
      clearTimeout(timer);
      resolve(got);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        got = claudeRateLimit(buf.slice(0, nl), opts.account) ?? got;
        buf = buf.slice(nl + 1);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end("Reply with OK.");
  });
}

/** The readings of every login, kept on the Mac and sent to padSync when they change (at most once a minute). */
export class UsageTracker {
  private byAccount = new Map<string, AccountUsage>();
  private sentBody = "";
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSent = 0;
  private send: (all: AccountUsage[]) => Promise<unknown>;
  private log: (s: string) => void;
  private sendGapMs: number;

  constructor(opts: { send: (all: AccountUsage[]) => Promise<unknown>; log?: (s: string) => void; sendGapMs?: number }) {
    this.send = opts.send;
    this.log = opts.log ?? (() => {});
    this.sendGapMs = opts.sendGapMs ?? 60_000;
  }

  record(u: AccountUsage | null) {
    if (!u) return;
    const before = this.byAccount.get(u.account);
    if (before && before.at > u.at) return;
    this.byAccount.set(u.account, u);
    this.scheduleSend(!!u.limited !== !!before?.limited);
  }

  get(account: string) {
    return this.byAccount.get(account);
  }

  list(): AccountUsage[] {
    return [...this.byAccount.values()].sort((a, b) => a.account.localeCompare(b.account));
  }

  /** Forgets logins that are gone from the catalog. */
  keep(accounts: Set<string>) {
    for (const id of this.byAccount.keys()) if (!accounts.has(id)) this.byAccount.delete(id);
  }

  /** The highest share used of any of a login's windows, or undefined with no reading. */
  peak(account: string): number | undefined {
    const u = this.byAccount.get(account);
    if (!u) return undefined;
    if (u.limited) return 100;
    return u.windows.reduce((m, w) => Math.max(m, w.usedPercent), 0);
  }

  private scheduleSend(urgent: boolean) {
    if (this.sendTimer) {
      if (!urgent) return;
      clearTimeout(this.sendTimer);
    }
    const wait = urgent ? 0 : Math.max(2000, this.lastSent + this.sendGapMs - Date.now());
    this.sendTimer = setTimeout(() => void this.flush(), wait);
    this.sendTimer.unref?.();
  }

  async flush() {
    this.sendTimer = null;
    const all = this.list();
    const body = JSON.stringify(all);
    if (body === this.sentBody) return;
    this.lastSent = Date.now();
    try {
      await this.send(all);
      this.sentBody = body;
    } catch (e) {
      this.log(`usage: could not send the limits: ${(e as Error).message}`);
    }
  }
}
