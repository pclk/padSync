// A course run's AI steps, live (src/lib/run-steps.ts, docs/developer/10-courses-and-pipeline.md "Watching a run").
// Principle 4 (show the AI's work) organised by principle 5: the run reads as its stages (concept
// tree, picking passages, reading maths, writing, checking…), each a folded group with its counts
// and time; a stage that's working opens on its own. A step opens to what it was given, its
// thinking as it streams, what it wrote, and what code kept of it, with the sub-agents it consulted.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { renderChatMarkdown } from "@/lib/markdown";
import { useModelCatalog } from "@/lib/task-models";
import { duration, fetchRunSteps, groupSteps, lastLine, mergeSteps, type RunStep, type StepGroup } from "@/lib/run-steps";
import { onRoomFrame, roomSocketOpen } from "@/lib/sync-socket";
import { SubagentCards, subtaskModel } from "../chat/Subagents";
import { Icon } from "../Icons";

const LIVE_MS = 1000;
/** With the sync socket open, the room's {t: "job"} hint says when to look; polling is a backstop. */
const HINTED_MS = 8000;
const HINT_MS = 120;

const isLive = (s: RunStep) => s.status === "queued" || s.status === "running";

/** A job's steps while it runs (only what changed), fetched when the room says it changed and polled as a backstop; once more when it ends. */
export function useRunSteps(jobId: string | null, live: boolean): { steps: RunStep[]; error: string } {
  const [state, setState] = useState<{ jobId: string | null; steps: RunStep[]; error: string }>({ jobId, steps: [], error: "" });
  useEffect(() => {
    if (!jobId) return;
    let stop = false;
    let at = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = 0;
    let busy = false;
    let again = false;
    const schedule = (ms: number) => {
      if (stop || (timer && due <= Date.now() + ms)) return;
      if (timer) clearTimeout(timer);
      due = Date.now() + ms;
      timer = setTimeout(() => { timer = undefined; void tick(); }, ms);
    };
    const tick = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try {
        const r = await fetchRunSteps(jobId, at);
        if (stop) return;
        at = r.at;
        setState((s) => ({ jobId, steps: mergeSteps(s.jobId === jobId ? s.steps : [], r.steps), error: "" }));
      } catch (e) {
        if (!stop) setState((s) => ({ ...s, jobId, error: (e as Error).message }));
      }
      busy = false;
      if (again) { again = false; schedule(HINT_MS); }
      else if (live) {
        const every = roomSocketOpen() ? HINTED_MS : LIVE_MS;
        schedule(document.visibilityState === "hidden" ? every * 5 : every);
      }
    };
    void tick();
    const off = live ? onRoomFrame((f) => { if (f.t === "job" && f.jobId === jobId) schedule(HINT_MS); }) : () => {};
    return () => {
      stop = true;
      off();
      if (timer) clearTimeout(timer);
    };
  }, [jobId, live]);
  return state.jobId === jobId ? state : { steps: [], error: "" };
}

/** Ticks once a second while something runs, so durations count up. */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

function Dot({ status }: { status: RunStep["status"] | "mixed" }) {
  const cls = status === "running" || status === "queued"
    ? "animate-pulse bg-brand-500 motion-reduce:animate-none"
    : status === "done" ? "bg-emerald-500" : status === "error" ? "bg-rose-500" : "bg-slate-300";
  return <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${cls}`} />;
}

const stateText = (s: RunStep, now: number) => {
  if (s.status === "queued") return "waiting";
  if (s.status === "running") return `working · ${duration(now - (s.startedAt ?? s.createdAt))}`;
  const took = s.startedAt && s.endedAt ? ` in ${duration(s.endedAt - s.startedAt)}` : "";
  if (s.status === "done") return `done${took}`;
  if (s.status === "cancelled") return "stopped";
  return `failed${took}`;
};

/**
 * Everything the AI did for one course job: the stages in order, the working one open. `jobId` is
 * the pipeline job; `live` while it runs.
 */
export function PipelineRun({ jobId, live, compact = false }: { jobId: string; live: boolean; compact?: boolean }) {
  const { steps, error } = useRunSteps(jobId, live);
  const now = useNow(live && steps.some(isLive));
  const groups = useMemo(() => groupSteps(steps, now), [steps, now]);
  const top = steps.filter((s) => !/t\d+$/.test(s.id));
  const running = top.filter(isLive).length;
  const failed = top.filter((s) => s.status === "error").length;
  if (!steps.length) {
    return (
      <p className="text-xs text-slate-500" data-run-steps="empty">
        {error ? `Couldn't load the AI steps: ${error}` : live ? "No AI steps yet: the Mac is reading files." : "This run made no AI calls (everything came from the cache)."}
      </p>
    );
  }
  const first = Math.min(...top.map((s) => s.startedAt ?? s.createdAt));
  const last = Math.max(...top.map((s) => s.endedAt ?? (isLive(s) ? now : s.startedAt ?? s.createdAt)));
  return (
    <div className="space-y-2" data-run-steps={jobId}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
        <Icon name="activity" />
        <span>
          {top.length} AI step{top.length === 1 ? "" : "s"}
          {running ? ` · ${running} working` : ""}
          {failed ? ` · ${failed} failed` : ""} · {duration(last - first)}
        </span>
      </p>
      {/* A thin bar per stage: how the run's time went. */}
      {!compact && groups.length > 1 && <StageBar groups={groups} />}
      <ol className="space-y-1.5">
        {groups.map((g) => (
          <Stage key={g.phase} group={g} jobId={jobId} now={now} />
        ))}
      </ol>
      {error && <p role="alert" className="text-xs text-rose-700">Couldn&apos;t refresh: {error}</p>}
    </div>
  );
}

function StageBar({ groups }: { groups: StepGroup[] }) {
  const total = groups.reduce((n, g) => n + Math.max(g.ms, 1), 0);
  return (
    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
      {groups.map((g, i) => (
        <span
          key={g.phase}
          title={`${g.label}: ${duration(g.ms)}`}
          className={`h-full ${g.running ? "animate-pulse bg-brand-400 motion-reduce:animate-none" : g.failed ? "bg-rose-400" : ["bg-emerald-400", "bg-emerald-300", "bg-teal-300", "bg-sky-300"][i % 4]}`}
          style={{ width: `${(Math.max(g.ms, 1) / total) * 100}%` }}
        />
      ))}
    </div>
  );
}

function Stage({ group, jobId, now }: { group: StepGroup; jobId: string; now: number }) {
  const [open, setOpen] = useState<boolean | null>(null);
  // Opens on its own while it works or when something failed; your choice wins once you make one.
  const shown = open ?? (group.running > 0 || group.failed > 0);
  const done = group.steps.filter((s) => s.status === "done").length;
  const status = group.running ? "running" : group.failed ? "error" : "done";
  return (
    <li className="rounded-xl border border-slate-200 bg-white" data-stage={group.phase}>
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <Dot status={status} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-800">{group.label}</span>
        <span className="shrink-0 text-xs tabular-nums text-slate-500">
          {done}/{group.steps.length}
          {group.failed ? ` · ${group.failed} failed` : ""} · {duration(group.ms)}
        </span>
        <span aria-hidden="true" className={`shrink-0 text-slate-400 transition-transform motion-reduce:transition-none ${shown ? "rotate-90" : ""}`}>›</span>
      </button>
      {!shown && group.running > 0 && (
        <p className="truncate border-t border-slate-100 px-3 py-1.5 text-xs italic text-slate-500">{liveLine(group.steps.find(isLive)!)}</p>
      )}
      {shown && (
        <ul className="divide-y divide-slate-100 border-t border-slate-100">
          {group.steps.map((s) => (
            <StepRow key={s.id} step={s} jobId={jobId} now={now} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** A working step's one line: the latest of its thinking, else of its text. */
const liveLine = (s: RunStep) => lastLine(s.progress || s.thinking) || `${s.title}…`;

type Tab = "outcome" | "output" | "thinking" | "given";

function StepRow({ step, jobId, now }: { step: RunStep & { subagents: RunStep[] }; jobId: string; now: number }) {
  const { accounts } = useModelCatalog();
  const [open, setOpen] = useState(false);
  const tabs = ([
    ["outcome", "Kept", !!step.outcome],
    ["output", "It wrote", !!step.output || !!step.error],
    ["thinking", "Thinking", !!step.thinking || (isLive(step) && !!step.progress)],
    ["given", "Given", !!step.inputs?.length],
  ] as const).filter(([, , has]) => has);
  const [tab, setTab] = useState<Tab | null>(null);
  const current: Tab | undefined = tab && tabs.some(([t]) => t === tab) ? tab : isLive(step) ? (tabs.find(([t]) => t === "thinking")?.[0] ?? tabs[0]?.[0]) : tabs[0]?.[0];
  return (
    <li className="text-sm" data-step={step.id} data-status={step.status}>
      <button className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-slate-50" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="mt-1.5"><Dot status={step.status} /></span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-slate-800">{step.title}</span>
          <span className="block text-xs text-slate-500">
            {subtaskModel(step, accounts)}
            {step.effort ? ` · ${step.effort}` : ""} · {stateText(step, now)}
            {step.subagents.length ? ` · consulted ${step.subagents.length}` : ""}
          </span>
          {isLive(step) && !open && <span className="mt-0.5 block truncate text-xs italic text-slate-500">{liveLine(step)}</span>}
          {!isLive(step) && !open && step.outcome && <span className="mt-0.5 block truncate text-xs text-slate-600">{lastLine(step.outcome.split("\n")[0].replace(/\*\*/g, ""), 200)}</span>}
          {step.status === "error" && !open && step.error && <span className="mt-0.5 block truncate text-xs text-rose-700">{step.error}</span>}
        </span>
      </button>
      {open && (
        <div className="space-y-2 px-3 pb-3 pl-7">
          {tabs.length > 1 && (
            <div role="tablist" aria-label="What this step did" className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs">
              {tabs.map(([t, label]) => (
                <button
                  key={t}
                  role="tab"
                  aria-selected={current === t}
                  className={`rounded-md px-2 py-1 ${current === t ? "bg-white text-slate-900 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}
                  onClick={() => setTab(t)}
                >
                  {label}
                  {t === "thinking" && isLive(step) ? " ·" : ""}
                </button>
              ))}
            </div>
          )}
          {current === "outcome" && step.outcome && <Prose md={step.outcome} />}
          {current === "output" && (
            <>
              {step.error && <p className="text-xs text-rose-700">{step.error}</p>}
              {step.output && <Prose md={step.output} />}
            </>
          )}
          {current === "thinking" && <Stream text={[step.thinking, isLive(step) ? step.progress : ""].filter(Boolean).join("\n\n")} live={isLive(step)} />}
          {current === "given" && (
            <ul className="space-y-0.5 text-xs text-slate-600">
              {step.inputs!.map((f) => (
                <li key={f.name} className="flex gap-2">
                  <Icon name="file" />
                  <span className="min-w-0 flex-1 truncate font-mono">{f.name}</span>
                  <span className="tabular-nums text-slate-400">{f.chars.toLocaleString()} chars</span>
                </li>
              ))}
            </ul>
          )}
          {step.subagents.length > 0 && <SubagentCards jobId={jobId} subtasks={step.subagents} accounts={accounts} />}
        </div>
      )}
    </li>
  );
}

function Prose({ md }: { md: string }) {
  return <div className="prose-pad chat-prose max-h-96 overflow-y-auto break-words text-sm" dangerouslySetInnerHTML={{ __html: renderChatMarkdown(md) }} />;
}

/** Streamed text that keeps to its end while it grows, unless you've scrolled up to read. */
function Stream({ text, live }: { text: string; live: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && live && pinned.current) el.scrollTop = el.scrollHeight;
  }, [text, live]);
  return (
    <pre
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-2 font-sans text-xs leading-relaxed text-slate-500"
    >
      {text || (live ? "…" : "")}
    </pre>
  );
}
