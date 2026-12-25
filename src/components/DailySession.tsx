import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Icon } from "./Icons";
import { buildDailySession, markActivity, type DailySessionPlan } from "@/lib/daily-session";
import { useCardsPerDay } from "@/lib/settings";

// Today's study session (FT-040) in the library's one home strip: the next thing to do and roughly
// how long, with Start; the whole day, each with why, on request. Start opens it (and the chat
// finds course evidence for it by itself); Done and Skip are kept for the day.

export function DailySession({ onNewCourse }: { onNewCourse?: () => void }) {
  const navigate = useNavigate();
  const [plan, setPlan] = useState<DailySessionPlan | null>(null);
  // One line at rest (P-15): the next thing to do; the whole day on request.
  const [open, setOpen] = useState(false);
  const [newPerDay] = useCardsPerDay();
  useEffect(() => {
    let current = true;
    void buildDailySession(Date.now(), { newPerDay }).then(
      (next) => { if (current) setPlan(next); },
      () => { if (current) setPlan(null); },
    );
    return () => { current = false; };
  }, [newPerDay]);
  if (!plan) return null;
  const left = plan.activities.filter((a) => a.status !== "done" && a.status !== "skipped");
  const next = left.find((a) => a.status === "active") ?? left[0];
  const act = async (id: string, status: "active" | "done" | "skipped", route?: string) => {
    if (id === "onboarding" && route === "/" && onNewCourse) return onNewCourse();
    setPlan(await markActivity(plan, id, status));
    if (route) navigate(route);
  };
  return (
    <section aria-label="Today's study session" className="study-strip min-w-0" data-daily-session>
      <div className="relative flex items-center gap-3.5 rounded-[inherit] px-4 py-4 sm:px-5">
        <svg aria-hidden="true" viewBox="0 0 400 80" preserveAspectRatio="none" className="study-contours hidden sm:block" fill="none" stroke="currentColor">
          {Array.from({ length: 17 }, (_, i) => (
            <path key={i} d={`M0 ${30 + i * 6} C100 ${122 + i * 2} 140 ${-43 + i * 6} 238 ${27 + i * 4} S355 ${12 + i * 5} 415 ${-18 + i * 4}`} />
          ))}
        </svg>
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-50 text-xl text-brand-700">
          <Icon name={next ? "sun" : "check"} />
        </span>
        <div className="relative min-w-0 flex-1">
          <div className="mb-0.5 flex items-center gap-2 text-xs font-medium text-slate-500">
            <span className="font-semibold text-brand-700">Today</span>
            {next && <span>· About {next.estimatedMinutes} min</span>}
          </div>
          <span className="block break-words text-[0.9375rem] font-semibold text-slate-900">{next?.kind === "onboarding" && next.target.route === "/" ? "Set up your first course" : next?.title ?? "All done for today"}</span>
        </div>
        <div className="relative flex shrink-0 items-center gap-1.5">
          {plan.activities.length > 1 && (
            <button type="button" className="icon-btn bg-white shadow-card pointer-coarse:size-11" aria-expanded={open} aria-label={open ? "Hide today's list" : `Show today's list (${left.length} to do)`} onClick={() => setOpen(!open)}>
              <Icon name="chevronDown" className={open ? "rotate-180" : ""} />
            </button>
          )}
          {next?.status === "pending" && <button type="button" className="btn btn-primary pointer-coarse:min-h-11" onClick={() => void act(next.id, "active", next.target.route)}>Start<Icon name="chevronRight" /></button>}
          {next?.status === "active" && <button type="button" className="btn btn-secondary pointer-coarse:min-h-11" onClick={() => void act(next.id, "done")}>Done</button>}
        </div>
      </div>
      {open && (
        <ol className="space-y-1.5 border-t border-slate-200 px-3 py-2">
          {plan.activities.map((a) => (
            <li key={a.id} data-activity={a.kind} data-status={a.status} className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${a.status === "active" ? "bg-brand-50" : ""}`}>
              <span className="min-w-0 flex-1">
                <span className={a.status === "done" || a.status === "skipped" ? "text-slate-400 line-through" : "text-slate-800"}>{a.title}</span>
                <span className="block text-xs text-slate-500">{a.reason} · ~{a.estimatedMinutes} min</span>
              </span>
              {a.status === "pending" && <button type="button" className="btn btn-primary btn-sm" onClick={() => void act(a.id, "active", a.target.route)}>Start</button>}
              {a.status === "active" && <button type="button" className="btn btn-secondary btn-sm" onClick={() => void act(a.id, "done")}>Done</button>}
              {(a.status === "pending" || a.status === "active") && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void act(a.id, "skipped")}>Skip</button>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
