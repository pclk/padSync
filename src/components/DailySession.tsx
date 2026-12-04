"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { buildDailySession, markActivity, type DailySessionPlan } from "@/lib/daily-session";

// Today's study session (FT-040) at the top of the library: what to do, in order, each with why
// and roughly how long; Start opens it (and the chat finds course evidence for it by itself);
// Done and Skip are kept for the day.

export function DailySession() {
  const router = useRouter();
  const [plan, setPlan] = useState<DailySessionPlan | null>(null);
  const [open, setOpen] = useState(true);
  useEffect(() => { void buildDailySession().then(setPlan, () => setPlan(null)); }, []);
  if (!plan) return null;
  const left = plan.activities.filter((a) => a.status !== "done" && a.status !== "skipped");
  const minutes = left.reduce((n, a) => n + a.estimatedMinutes, 0);
  const act = async (id: string, status: "active" | "done" | "skipped", route?: string) => {
    setPlan(await markActivity(plan, id, status));
    if (route) router.push(route);
  };
  return (
    <section aria-label="Today's study session" className="mb-5 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-card" data-daily-session>
      <button type="button" className="flex w-full items-center justify-between text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="font-medium text-slate-900">Today&apos;s study session</span>
        <span className="text-xs text-slate-500">{left.length ? `${left.length} to do · about ${minutes} min` : "All done for today"}</span>
      </button>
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
