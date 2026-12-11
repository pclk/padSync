// One progress bar for work that takes more than a moment (docs/performance-plan.md §2): imports,
// exports, downloads, course runs. Determinate when the work knows how far it is (`value` 0–1),
// a moving stripe when it doesn't; an optional line under it says what is happening ("Page 4 of
// 12", "12.4 / 28.0 MB"), and Cancel sits beside it when the work can stop.

export function ProgressBar({ value, label, detail, onCancel, thin }: {
  /** 0–1, or null while the total isn't known. */
  value: number | null;
  /** What the bar measures, for screen readers ("PDF export progress"). */
  label: string;
  /** Shown under the bar. */
  detail?: string;
  onCancel?: () => void;
  /** A hairline (a card's footer) without the percentage. */
  thin?: boolean;
}) {
  const pct = value === null ? null : Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div className="w-full" data-progress={pct ?? "indeterminate"}>
      <div className="flex items-center gap-3">
        <div className={`${thin ? "h-1" : "h-1.5"} relative flex-1 overflow-hidden rounded-full bg-slate-100`}>
          {pct === null ? (
            <div className="absolute inset-y-0 w-1/3 animate-[progress-slide_1.2s_ease-in-out_infinite] rounded-full bg-brand-500 motion-reduce:animate-none motion-reduce:w-full motion-reduce:opacity-40" />
          ) : (
            <div className="h-full rounded-full bg-brand-600 transition-[width] duration-300" style={{ width: `${pct}%` }} />
          )}
        </div>
        <progress aria-label={label} {...(pct === null ? {} : { value: pct, max: 100 })} className="sr-only" />
        {!thin && pct !== null && <span className="w-10 text-right text-xs tabular-nums text-slate-500">{pct}%</span>}
        {onCancel && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      {detail && <p className="mt-1 text-xs tabular-nums text-slate-500">{detail}</p>}
    </div>
  );
}

/** "about 3 min left", "under a minute left". */
export function timeLeft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  if (ms < 60_000) return "under a minute left";
  const min = Math.round(ms / 60_000);
  return min < 60 ? `about ${min} min left` : `about ${Math.round(min / 6) / 10} h left`;
}

/** "12.4 / 28.0 MB". */
export function mb(done: number, total?: number | null): string {
  const f = (n: number) => (n / 1_048_576).toFixed(1);
  return total ? `${f(done)} / ${f(total)} MB` : `${f(done)} MB`;
}
