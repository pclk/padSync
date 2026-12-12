import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Icon } from "./Icons";
import { buildDailySession, markActivity, type DailySessionPlan } from "@/lib/daily-session";

// Today's study session (FT-040) in the library's one home strip: the next thing to do and roughly
// how long, with Start; the whole day, each with why, on request. Start opens it (and the chat
// finds course evidence for it by itself); Done and Skip are kept for the day.

export function DailySession() {
  const navigate = useNavigate();
  const [plan, setPlan] = useState<DailySessionPlan | null>(null);
  // One line at rest (P-15): the next thing to do; the whole day on request.
  const [open, setOpen] = useState(false);
  useEffect(() => { void buildDailySession().then(setPlan, () => setPlan(null)); }, []);
  if (!plan) return null;
  const left = plan.activities.filter((a) => a.status !== "done" && a.status !== "skipped");
  const next = left.find((a) => a.status === "active") ?? left[0];
  const act = async (id: string, status: "active" | "done" | "skipped", route?: string) => {
    setPlan(await markActivity(plan, id, status));
    if (route) navigate(route);
  };
  return (
    <section aria-label="Today's study session" className="min-w-0 flex-1" data-daily-session>
      <div className="flex min-w-0 items-center gap-2">
        <span className="font-semibold text-slate-900">Today</span>
        <span className="min-w-0 truncate text-slate-600">{next ? `${next.title} · ~${next.estimatedMinutes} min` : "All done for today"}</span>
        {plan.activities.length > 1 && (
          <button type="button" className="btn btn-ghost btn-sm px-1.5" aria-expanded={open} aria-label={open ? "Hide today's list" : `Show today's list (${left.length} to do)`} onClick={() => setOpen(!open)}>
            <Icon name="chevronDown" className={open ? "rotate-180" : ""} />
          </button>
        )}
        {next?.status === "pending" && <button type="button" className="btn btn-primary btn-sm" onClick={() => void act(next.id, "active", next.target.route)}>Start</button>}
        {next?.status === "active" && <button type="button" className="btn btn-secondary btn-sm" onClick={() => void act(next.id, "done")}>Done</button>}
      </div>
      {open && (
        <ol className="mt-2 space-y-1.5">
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
