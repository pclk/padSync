// The shared pieces behind the owner's "quiet" rules (docs/developer/00-philosophy.md, principle 5;
// docs/ui-redesign-plan.md, step 3). The Mac app's twins are in mac/PadSyncMac/Design/PadQuiet.swift.
import { useState, type ReactNode } from "react";
import { Icon } from "./Icons";
import { exactDate, shortDate } from "@/lib/dates";

/** How long an Undo toast stays. */
export const UNDO_TOAST_MS = 6000;

/**
 * A brief message with Undo, only for moves, deletes and cross-device actions (P-08, P-19). Ordinary
 * actions confirm themselves through their result.
 */
export function UndoToast({ message, raised, onUndo, onClose }: { message: string; raised?: boolean; onUndo?: () => void; onClose?: () => void }) {
  return (
    <div role="status" data-no-marquee className={`card fixed left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 items-center gap-3 py-2 pl-4 pr-2 text-sm text-slate-700 shadow-lift ${raised ? "bottom-28 sm:bottom-24" : "bottom-6"}`}>
      <span className="min-w-0 flex-1 truncate">{message}</span>
      {onUndo && <button type="button" onClick={onUndo} className="btn btn-sm btn-ghost font-semibold !text-brand-700">Undo</button>}
      {onClose && <button type="button" onClick={onClose} aria-label="Dismiss" className="icon-btn h-7 w-7"><Icon name="x" /></button>}
    </div>
  );
}

/** An error at the thing that failed: one line, one fix, the full text on demand (P-29). */
export function InlineError({ message, detail, fixLabel, onFix, className = "" }: { message: string; detail?: string; fixLabel?: string; onFix?: () => void; className?: string }) {
  const [open, setOpen] = useState(false);
  const more = !!detail && detail !== message;
  return (
    <div role="alert" className={`flex items-start gap-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-sm text-slate-700 ${className}`}>
      <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-rose-600" />
      <span className={`min-w-0 flex-1 select-text ${open ? "whitespace-pre-wrap break-words" : "truncate"}`}>{open && detail ? detail : message}</span>
      {more && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setOpen((o) => !o)}>{open ? "Less" : "Details"}</button>}
      {fixLabel && onFix && <button type="button" className="btn btn-sm btn-secondary" onClick={onFix}>{fixLabel}</button>}
    </div>
  );
}

/** An empty screen: one short title, one sentence at most, one action (P-17). */
export function EmptyLine({ title, message, action, className = "" }: { title: string; message?: string; action?: ReactNode; className?: string }) {
  return (
    <div className={`flex flex-col items-center gap-1.5 px-6 py-10 text-center ${className}`}>
      <p className="text-base font-semibold text-slate-900">{title}</p>
      {message && <p className="max-w-sm text-sm text-slate-600">{message}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

/** A count that shows only when it's non-zero and something waits for the user (P-04). */
export function CountBadge({ value, tone = "neutral" }: { value: number; tone?: "neutral" | "accent" | "warn" }) {
  if (value <= 0) return null;
  const cls = tone === "accent" ? "bg-brand-600 text-white" : tone === "warn" ? "bg-amber-600 text-white" : "bg-slate-100 text-slate-600";
  return <span aria-label={`${value} waiting`} className={`inline-flex min-w-[1.125rem] items-center justify-center rounded-full px-1.5 text-xs font-semibold tabular-nums leading-[1.125rem] ${cls}`}>{value > 999 ? "999+" : value}</span>;
}

/** A short relative date with the exact time on hover (P-41). */
export function RelativeTime({ at, now, className = "" }: { at: string | number | Date; now?: number; className?: string }) {
  return <time className={`tabular-nums ${className}`} dateTime={new Date(typeof at === "string" ? Date.parse(at) : at).toISOString()} title={exactDate(at)}>{shortDate(at, now)}</time>;
}

/** A stable list's worth of muted placeholder rows while a collection first loads (M-076). */
export function SkeletonRows({ count = 6, label = "Loading" }: { count?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3 py-4">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <div className="h-[34px] w-7 rounded bg-slate-100" />
          <div className="flex flex-col gap-1.5">
            <div className="h-2.5 rounded bg-slate-100" style={{ width: 160 + ((i * 37) % 120) }} />
            <div className="h-2 w-[90px] rounded bg-slate-50" />
          </div>
        </div>
      ))}
    </div>
  );
}
