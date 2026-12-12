import { useState } from "react";
import type { CatalogAccount, Subtask } from "@/lib/chat-types";
import { cancelSubtask } from "@/lib/chat-api";
import { renderChatMarkdown } from "@/lib/markdown";
import { Icon } from "../Icons";

const live = (s: Subtask) => s.status === "queued" || s.status === "running";

/** "Codex · GPT-6.2" from the catalog, or the raw ids when the Mac hasn't listed it. */
export function subtaskModel(s: Subtask, accounts: CatalogAccount[]): string {
  const a = accounts.find((x) => x.id === s.account);
  const m = a?.models.find((x) => x.id === s.model);
  return `${a?.label ?? s.account} · ${m?.label ?? s.model}`;
}

/** "running 1m 20s", "done in 42s", "queued", "stopped". */
export function subtaskState(s: Subtask, now = Date.now()): string {
  const secs = (ms: number) => {
    const t = Math.max(0, Math.round(ms / 1000));
    return t < 60 ? `${t}s` : `${Math.floor(t / 60)}m ${t % 60}s`;
  };
  if (s.cancelRequested) return "stopping…";
  if (s.status === "queued") return "waiting for a free slot";
  if (s.status === "running") return `working · ${secs(now - (s.startedAt ?? s.createdAt))}`;
  const took = s.startedAt && s.endedAt ? ` in ${secs(s.endedAt - s.startedAt)}` : "";
  if (s.status === "done") return `done${took}`;
  if (s.status === "cancelled") return "stopped";
  return "failed";
}

/**
 * The sub-agents the lead called on in this turn (docs/developer/09-chat-and-voice.md), one card each: who, at what
 * effort, what it's doing, and a stop button while it works. A finished card opens to its answer.
 * The lead's reply says what it made of them; these are the receipts.
 */
export function SubagentCards({ jobId, subtasks, accounts }: { jobId: string; subtasks: Subtask[]; accounts: CatalogAccount[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const running = subtasks.filter(live).length;
  // One line, folded by default (P-09): every card stays recorded and one click away.
  const [shown, setShown] = useState(false);
  const n = running || subtasks.length;
  return (
    <div className="space-y-1.5" aria-label="Other models consulted">
      <button type="button" aria-expanded={shown} onClick={() => setShown(!shown)} className="-ml-1 flex items-center gap-1.5 rounded-lg px-1 py-0.5 text-xs text-slate-500 hover:text-slate-800">
        <Icon name="layers" />
        {running ? `Asking ${n === 1 ? "another model" : `${n} other models`}…` : `${n === 1 ? "1 other model" : `${n} other models`} consulted`}
        <Icon name={shown ? "chevronDown" : "chevronRight"} />
      </button>
      <ul className="space-y-1.5" hidden={!shown}>
        {subtasks.map((s) => (
          <li key={s.id} className="rounded-xl border border-slate-200 bg-white text-sm" data-subtask={s.id} data-status={s.status}>
            <div className="flex items-center gap-2 px-3 py-2">
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  live(s) ? "animate-pulse bg-brand-500 motion-reduce:animate-none" : s.status === "done" ? "bg-emerald-500" : s.status === "error" ? "bg-rose-500" : "bg-slate-300"
                }`}
              />
              <button
                className="min-w-0 flex-1 text-left disabled:cursor-default"
                disabled={!s.output && !s.error}
                aria-expanded={open === s.id}
                onClick={() => setOpen(open === s.id ? null : s.id)}
              >
                <span className="block truncate font-medium text-slate-800">{s.title}</span>
                <span className="block break-words text-xs text-slate-500">
                  {subtaskModel(s, accounts)}
                  {s.effort ? ` · ${s.effort}` : ""} · {subtaskState(s)}
                  {s.background ? " · answers in a new message" : ""}
                </span>
              </button>
              {live(s) && !s.cancelRequested && (
                <button
                  className="icon-btn h-7 w-7 shrink-0 rounded-lg pointer-coarse:h-10 pointer-coarse:w-10"
                  aria-label={`Stop ${s.title}`}
                  title="Stop this sub-agent"
                  onClick={() => {
                    setError("");
                    cancelSubtask(jobId, s.id).catch((e: Error) => setError(e.message));
                  }}
                >
                  <Icon name="stop" />
                </button>
              )}
            </div>
            {live(s) && s.progress && <p className="line-clamp-2 border-t border-slate-100 px-3 py-1.5 text-xs text-slate-500">{s.progress}</p>}
            {open === s.id && (
              <div className="max-h-96 overflow-y-auto border-t border-slate-100 px-3 py-2">
                {s.error && <p className="mb-1 text-xs text-rose-700">{s.error}</p>}
                {s.output && <div className="prose-pad chat-prose break-words text-sm" dangerouslySetInnerHTML={{ __html: renderChatMarkdown(s.output) }} />}
              </div>
            )}
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}
