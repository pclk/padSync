import { useMemo, useState } from "react";
import { renderChatMarkdown } from "@/lib/markdown";
import type { HintLadder } from "@/lib/hints";
import type { ProblemSolutionPlan } from "@/lib/solution-plan";
import { Icon } from "../Icons";

const KIND = { question: "Question", nudge: "Nudge", next_step: "Next step" } as const;

/**
 * Help on a problem, a little at a time (FT-031; docs/developer/11-studying.md "Coaching a problem").
 * It lives in the chat, outside the page, so nothing on the page moves when it opens or grows.
 *
 * - With the problem's hidden solution plan (src/lib/solution-plan.ts): a numbered pill per key
 *   move — done when the tutor said you made it (`done`), else hidden — and "Reveal next step",
 *   which shows only the next move not yet made (what it is and why it holds). Later moves and
 *   the full solution stay off the page; the full solution needs its own, confirmed, reveal.
 * - With a hint ladder: the first hint only; each further one when you ask for it.
 * Either works alone: without a plan yet, the ladder is the card.
 */
export function HintCard({ ladder, plan, done = [] }: { ladder?: HintLadder | null; plan?: ProblemSolutionPlan | null; done?: string[] }) {
  return (
    <div className="mt-2 space-y-2 rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-sm" data-hint-card {...(ladder ? { "data-hints-total": ladder.steps.length } : {})}>
      {plan && <MovesPanel plan={plan} done={done} />}
      {ladder && <Ladder ladder={ladder} />}
    </div>
  );
}

function MovesPanel({ plan, done }: { plan: ProblemSolutionPlan; done: string[] }) {
  const [revealed, setRevealed] = useState<string[]>([]);
  const [solution, setSolution] = useState<"hidden" | "confirm" | "shown">("hidden");
  const made = new Set(done);
  const next = plan.keyMoves.find((m) => !made.has(m.id) && !revealed.includes(m.id));
  const open = plan.keyMoves.filter((m) => made.has(m.id) || revealed.includes(m.id));
  const html = useMemo(() => new Map(open.map((m) => [m.id, renderChatMarkdown(`**${m.label}.** ${m.warrant}`)])), [open]);
  const solutionHtml = useMemo(() => (solution === "shown" ? renderChatMarkdown(plan.canonicalSolution) : ""), [solution, plan.canonicalSolution]);
  return (
    <div className="space-y-2" data-moves-panel data-moves-done={plan.keyMoves.filter((m) => made.has(m.id)).length} data-moves-revealed={revealed.length}>
      <p className="flex items-center gap-1.5 font-medium text-amber-900"><Icon name="bulb" /> Key moves</p>
      <ol className="flex flex-wrap gap-1.5" aria-label="Key moves">
        {plan.keyMoves.map((m, i) => {
          const state = made.has(m.id) ? "done" : revealed.includes(m.id) ? "revealed" : "hidden";
          return (
            <li key={m.id} data-move={m.id} data-move-state={state}
              className={`rounded-full px-2 py-0.5 text-xs font-medium ${state === "done" ? "bg-emerald-100 text-emerald-800" : state === "revealed" ? "bg-amber-200 text-amber-900" : "bg-white/80 text-slate-500"}`}
              aria-label={`Move ${i + 1}: ${state === "hidden" ? "not yet" : state}`}>
              {state === "done" ? "✓ " : ""}{i + 1}
            </li>
          );
        })}
      </ol>
      {open.length > 0 && (
        <ol className="space-y-1.5">
          {open.map((m) => (
            <li key={m.id} className="rounded-lg bg-white/80 p-2" data-move-text={m.id}>
              <span className="prose-pad chat-prose inline" dangerouslySetInnerHTML={{ __html: html.get(m.id) ?? "" }} />
            </li>
          ))}
        </ol>
      )}
      <div className="flex flex-wrap gap-2">
        {next && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRevealed([...revealed, next.id])} data-reveal-next>Reveal next step</button>}
        {!next && solution === "hidden" && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSolution("confirm")} data-reveal-solution>Show the full solution</button>}
        {solution === "confirm" && (
          <>
            <span className="text-xs text-amber-900">Sure? It's the whole worked answer.</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSolution("shown")} data-confirm-solution>Yes, show it</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSolution("hidden")}>Not yet</button>
          </>
        )}
      </div>
      {solution === "shown" && <div className="prose-pad chat-prose rounded-lg bg-white/80 p-2" data-canonical-solution dangerouslySetInnerHTML={{ __html: solutionHtml }} />}
    </div>
  );
}

function Ladder({ ladder }: { ladder: HintLadder }) {
  const [shown, setShown] = useState(1);
  const [stopped, setStopped] = useState(false);
  const visible = ladder.steps.slice(0, shown);
  const html = useMemo(() => visible.map((s) => renderChatMarkdown(s.prompt)), [visible]);
  const more = ladder.steps.length - shown;
  return (
    <div className="space-y-2" data-hints-shown={shown} data-hints-total={ladder.steps.length}>
      <p className="flex items-center gap-1.5 font-medium text-amber-900"><Icon name="bulb" /> Hint{ladder.steps.length > 1 ? ` ${shown} of ${ladder.steps.length}` : ""}</p>
      {ladder.groundedIn && <p className="text-xs text-amber-800">From your section: {ladder.groundedIn}</p>}
      <ol className="space-y-2">
        {visible.map((s, i) => (
          <li key={s.level} className="rounded-lg bg-white/80 p-2" data-hint-level={s.level}>
            <span className="mr-1 text-xs font-medium uppercase tracking-wide text-amber-700">{KIND[s.kind]}</span>
            <span className="prose-pad chat-prose inline" dangerouslySetInnerHTML={{ __html: html[i] }} />
          </li>
        ))}
      </ol>
      {more > 0 && !stopped && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShown(shown + 1)}>Next hint ({shown + 1} of {ladder.steps.length})</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setStopped(true)}>Stop — I&apos;ll try from here</button>
        </div>
      )}
      {stopped && more > 0 && <button type="button" className="text-xs text-amber-800 underline" onClick={() => setStopped(false)}>More hints are here if you want them</button>}
    </div>
  );
}
