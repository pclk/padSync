"use client";
import type { AccountUsage } from "@/lib/chat-types";
import { atLimit, blockedUntil, effectiveWindows, leftNow, readingAge, resetsIn, shortWindow, useAccountUsage, usageTone } from "@/lib/account-usage";

const BAR: Record<string, string> = { ok: "bg-brand-500", high: "bg-amber-500", full: "bg-rose-500", none: "bg-slate-300" };
const TEXT: Record<string, string> = { ok: "text-slate-500", high: "text-amber-700", full: "text-rose-700", none: "text-slate-400" };

// Shown as what's left, as Claude Code, Codex and T3 show it. At its limit a login has nothing left
// in any window until its fullest one resets (bridge/usage-windows.ts).

/** A login's plan windows as bars of what's left, with when each starts over (Settings → Models). */
export function UsageBars({ usage }: { usage: AccountUsage }) {
  const until = blockedUntil(usage);
  return (
    <div className="space-y-1.5" data-usage={usage.account}>
      {effectiveWindows(usage).map((w) => {
        const tone = usageTone(w.leftPercent);
        const reset = w.usableAt ?? w.resetsAt;
        return (
          <div key={w.id} className="flex items-center gap-2 text-xs">
            <span className="w-24 shrink-0 truncate text-slate-500">{w.label}</span>
            <span
              className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100"
              role="meter"
              aria-label={`${w.label} left`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(w.leftPercent)}
            >
              <span className={`block h-full rounded-full ${BAR[tone]}`} style={{ width: `${w.leftPercent > 0 ? Math.max(2, w.leftPercent) : 0}%` }} />
            </span>
            <span className={`w-36 shrink-0 text-right tabular-nums ${TEXT[tone]}`}>
              {Math.round(w.leftPercent)}% left{reset ? ` · resets ${resetsIn(reset)}` : ""}
            </span>
          </div>
        );
      })}
      <p className="text-[11px] text-slate-400">
        {atLimit(usage) ? `At its limit${until ? `, usable again ${resetsIn(until)}` : ""} · ` : ""}
        {usage.plan ? `${usage.plan[0].toUpperCase()}${usage.plan.slice(1)} plan · ` : ""}read {readingAge(usage.at)}
      </p>
    </div>
  );
}

/** "5h 86% · wk 33% left", coloured by the least left (the model picker's login headings). */
export function UsageChip({ usage }: { usage: AccountUsage | undefined }) {
  if (!usage?.windows.length) return null;
  const left = leftNow(usage);
  const until = blockedUntil(usage);
  const windows = effectiveWindows(usage);
  const title = windows.map((w) => `${w.label}: ${Math.round(w.leftPercent)}% left${(w.usableAt ?? w.resetsAt) ? `, resets ${resetsIn(w.usableAt ?? w.resetsAt)}` : ""}`).join("\n");
  return (
    <span className={`ml-auto shrink-0 text-[11px] tabular-nums ${TEXT[usageTone(left)]}`} title={`${title}\nRead ${readingAge(usage.at)}`}>
      {atLimit(usage) ? `At limit${until ? ` · back ${resetsIn(until)}` : ""}` : `${windows.map((w) => `${shortWindow(w)} ${Math.round(w.leftPercent)}%`).join(" · ")} left`}
    </span>
  );
}

/** UsageChip for one login, fetching the readings itself: only while it's shown (an open menu). */
export function LiveUsageChip({ account }: { account: string }) {
  const usage = useAccountUsage();
  return <UsageChip usage={usage.find((u) => u.account === account)} />;
}
