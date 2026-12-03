"use client";
import type { CatalogAccount, Subtask } from "@/lib/chat-types";
import { SUPPORT_LABEL, type Difference } from "@/lib/differences";
import { renderChatMarkdown } from "@/lib/markdown";
import { Icon } from "../Icons";
import { subtaskModel } from "./Subagents";

const TONE: Record<Difference["support"], string> = {
  sources: "bg-emerald-50 text-emerald-700",
  models: "bg-sky-50 text-sky-700",
  unchecked: "bg-slate-100 text-slate-600",
};

/**
 * Where the lead and its sub-agents differed (src/lib/differences.ts): each point's sentence, what
 * each side said, what the lead decided, and what that rests on. The sentences are marked in the
 * reply; tapping one opens its point here.
 */
export function Differences({ points, subtasks, accounts, leadLabel, open, onOpen }: {
  points: Difference[];
  subtasks: Subtask[];
  accounts: CatalogAccount[];
  leadLabel: string;
  open: number | null;
  onOpen(i: number | null): void;
}) {
  const who = (id: string) => {
    if (id === "lead") return `${leadLabel} (answering)`;
    const s = subtasks.find((x) => x.id === id);
    return s ? subtaskModel(s, accounts) : id;
  };
  return (
    <div className="space-y-1.5" aria-label="Where the models differed">
      <p className="flex items-center gap-1.5 text-xs text-amber-700">
        <Icon name="alert" />
        The models differed on {points.length} point{points.length === 1 ? "" : "s"}
      </p>
      <ul className="space-y-1.5">
        {points.map((p, i) => (
          <li key={i} id={`difference-${i}`} className="rounded-xl border border-amber-200 bg-white text-sm" data-difference-point={i}>
            <button className="flex w-full items-start gap-2 px-3 py-2 text-left" aria-expanded={open === i} onClick={() => onOpen(open === i ? null : i)}>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-slate-800">“{p.claim}”</span>
                <span className="mt-0.5 block text-xs text-slate-500">{p.positions.length} views · decided on what&apos;s {p.support === "sources" ? "in your sources" : p.support === "models" ? "agreed by most models" : "not checked"}</span>
              </span>
              <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${TONE[p.support]}`}>{SUPPORT_LABEL[p.support]}</span>
            </button>
            {open === i && (
              <div className="space-y-2 border-t border-amber-100 px-3 py-2">
                {p.positions.map((x, k) => (
                  <div key={k}>
                    <p className="text-xs font-semibold text-slate-600">{who(x.who)}</p>
                    <div className="prose-pad chat-prose break-words text-sm" dangerouslySetInnerHTML={{ __html: renderChatMarkdown(x.says) }} />
                  </div>
                ))}
                {p.decided && (
                  <div className="rounded-lg bg-slate-50 px-2.5 py-1.5">
                    <p className="text-xs font-semibold text-slate-600">Decided</p>
                    <div className="prose-pad chat-prose break-words text-sm" dangerouslySetInnerHTML={{ __html: renderChatMarkdown(p.decided) }} />
                  </div>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
