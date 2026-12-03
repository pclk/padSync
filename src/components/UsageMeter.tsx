"use client";
import type { AccountUsage } from "@/lib/chat-types";
import { peakPercent, readingAge, resetsIn, shortWindow, useAccountUsage, usageTone } from "@/lib/account-usage";

const BAR: Record<string, string> = { ok: "bg-brand-500", high: "bg-amber-500", full: "bg-rose-500", none: "bg-slate-300" };
const TEXT: Record<string, string> = { ok: "text-slate-500", high: "text-amber-700", full: "text-rose-700", none: "text-slate-400" };

/** A login's plan windows as bars, with when each starts over (Settings → Models). */
export function UsageBars({ usage }: { usage: AccountUsage }) {
  return (
    <div className="space-y-1.5" data-usage={usage.account}>
      {usage.windows.map((w) => {
        const tone = usageTone(usage.limited ? 100 : w.usedPercent);
        return (
          <div key={w.id} className="flex items-center gap-2 text-xs">
            <span className="w-24 shrink-0 truncate text-slate-500">{w.label}</span>
            <span
              className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100"
              role="meter"
              aria-label={`${w.label} used`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={w.usedPercent}
            >
              <span className={`block h-full rounded-full ${BAR[tone]}`} style={{ width: `${Math.max(2, w.usedPercent)}%` }} />
            </span>
            <span className={`w-32 shrink-0 text-right tabular-nums ${TEXT[tone]}`}>
              {Math.round(w.usedPercent)}%{w.resetsAt ? ` · resets ${resetsIn(w.resetsAt)}` : ""}
            </span>
          </div>
        );
      })}
      <p className="text-[11px] text-slate-400">
        {usage.limited ? "At its limit now · " : ""}
        {usage.plan ? `${usage.plan[0].toUpperCase()}${usage.plan.slice(1)} plan · ` : ""}read {readingAge(usage.at)}
      </p>
    </div>
  );
}

/** "5h 72% · wk 62%", coloured by the fullest window (the model picker's login headings). */
export function UsageChip({ usage }: { usage: AccountUsage | undefined }) {
  if (!usage?.windows.length) return null;
  const tone = usageTone(peakPercent(usage));
  const title = usage.windows.map((w) => `${w.label}: ${Math.round(w.usedPercent)}% used${w.resetsAt ? `, resets ${resetsIn(w.resetsAt)}` : ""}`).join("\n");
  return (
    <span className={`ml-auto shrink-0 text-[11px] tabular-nums ${TEXT[tone]}`} title={`${title}\nRead ${readingAge(usage.at)}`}>
      {usage.limited ? "At limit" : usage.windows.map((w) => `${shortWindow(w)} ${Math.round(w.usedPercent)}%`).join(" · ")}
    </span>
  );
}

/** UsageChip for one login, fetching the readings itself: only while it's shown (an open menu). */
export function LiveUsageChip({ account }: { account: string }) {
  const usage = useAccountUsage();
  return <UsageChip usage={usage.find((u) => u.account === account)} />;
}
