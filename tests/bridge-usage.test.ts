import { describe, expect, it, vi } from "vitest";
import { claudeRateLimit, codexUsage, minutesLabel, UsageTracker, type AccountUsage } from "../bridge/usage";

// Plan usage on the Mac (bridge/usage.ts): Claude's from its stream, Codex's from its app server.

describe("claudeRateLimit", () => {
  const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1796282400, rateLimitType: "five_hour", unifiedWindows: { seven_day: { utilization: 0.62, resetsAt: 1796382000, status: "allowed" }, five_hour: { utilization: 0.723, resetsAt: 1796282400, status: "allowed" } } } });

  it("reads each window, shortest first, as percent with reset times in ms", () => {
    expect(claudeRateLimit(line, "claude_work", 5)).toEqual({
      account: "claude_work", agent: "claude", at: 5,
      windows: [
        { id: "five_hour", label: "5 hours", usedPercent: 72.3, windowMins: 300, resetsAt: 1796282400_000 },
        { id: "seven_day", label: "Week", usedPercent: 62, windowMins: 10_080, resetsAt: 1796382000_000 },
      ],
    });
  });

  it("marks a refused login and ignores every other line", () => {
    expect(claudeRateLimit(line.replace('"status":"allowed",', '"status":"rejected",'), "claude")?.limited).toBe(true);
    expect(claudeRateLimit(JSON.stringify({ type: "assistant", message: { content: [] } }), "claude")).toBeNull();
    expect(claudeRateLimit('{"type":"rate_limit_event"', "claude")).toBeNull();
    expect(claudeRateLimit(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }), "claude")).toBeNull();
  });
});

describe("codexUsage", () => {
  it("reads the app server's windows and plan", () => {
    const u = codexUsage({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: 1796285764 }, secondary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 1796719970 }, planType: "education", rateLimitReachedType: null } }, "codex_work", 1);
    expect(u).toEqual({
      account: "codex_work", agent: "codex", at: 1, plan: "education",
      windows: [
        { id: "300m", label: "5 hours", usedPercent: 33, windowMins: 300, resetsAt: 1796285764_000 },
        { id: "10080m", label: "Week", usedPercent: 6, windowMins: 10080, resetsAt: 1796719970_000 },
      ],
    });
    expect(codexUsage({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, windowDurationMins: 10080 }, secondary: null } }, "codex_personal")?.limited).toBe(true);
    expect(codexUsage({}, "codex")).toBeNull();
    expect(minutesLabel(1440)).toBe("Day");
  });
});

describe("UsageTracker", () => {
  const u = (account: string, at: number, used: number, limited = false): AccountUsage => ({ account, agent: "claude", at, windows: [{ id: "five_hour", label: "5 hours", usedPercent: used }, { id: "seven_day", label: "Week", usedPercent: used / 2 }], ...(limited ? { limited } : {}) });

  it("keeps the newest reading per login, sends at most once a gap, and at once when a login is refused", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => {});
      const t = new UsageTracker({ send, sendGapMs: 60_000 });
      t.record(u("claude", 10, 50));
      t.record(u("claude", 5, 99));
      expect(t.peak("claude")).toBe(50);
      await vi.advanceTimersByTimeAsync(2000);
      expect(send).toHaveBeenCalledTimes(1);
      t.record(u("claude", 20, 60));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(send).toHaveBeenCalledTimes(1);
      t.record(u("claude", 30, 100, true));
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(2);
      expect(t.peak("claude")).toBe(100);
      t.keep(new Set(["codex"]));
      expect(t.list()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
