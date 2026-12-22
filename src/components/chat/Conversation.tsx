import { memo, useEffect, useRef, useState } from "react";
import type { CatalogAccount, ChatAgent, ChatOptions, Turn } from "@/lib/chat-types";
import type { SectionEntity } from "@/lib/types";
import { hasNewOutput, queuedAfterPrevious } from "@/lib/chat-ui";
import { turnCost, type Price } from "@/lib/chat-cost";
import { READING_PROMPTS } from "@/lib/reading";
import { Message } from "./Message";
import study from "@/notebook/Notebook.xcassets/NotebookStudy.imageset/Study.svg";
import { NotebookGlyph } from "../NotebookGlyph";
import { Icon } from "../Icons";
import type { Outgoing } from "./useChat";

// At most two, quiet, about what's attached (P-25).
const SUGGESTIONS = ["Explain this page", "Check my working"];

/** Re-renders when its turns or handlers change, not when the composer below it does. */
export const Conversation = memo(ConversationView);

function ConversationView(p: {
  turns: Turn[];
  /** Turns the iPad app asked in this chat (useChat), each marked where it landed. */
  fromIpad?: ReadonlySet<string>;
  /** The question being sent, before the server has its turn. */
  outgoing?: Outgoing | null;
  notebookId: string;
  sections: SectionEntity[];
  action(kind: string, turn: Turn): void;
  edit(turn: Turn, question: string): Promise<void>;
  fork(turn: Turn, question: string): Promise<void>;
  modelLabel(s: { agent: ChatAgent; options: ChatOptions }): string;
  priceOf(s: { agent: ChatAgent; options: ChatOptions }): Price | null;
  /** The Mac's logins, to name sub-agents' models. */
  accounts: CatalogAccount[];
  /** Fills the composer from an empty-state suggestion. */
  suggest(text: string): void;
  /** The empty chat's line and suggestions, when not the notebook's. */
  readingCompanion?: boolean;
  intro?: { text: string; suggestions: string[] };
  loading: boolean;
}) {
  const suggestions = p.readingCompanion
    ? READING_PROMPTS.filter((prompt) => !prompt.voice && prompt.context === "chat")
    : (p.intro?.suggestions ?? SUGGESTIONS).map((text) => ({ label: text, text }));
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [newText, setNewText] = useState(false);
  const previous = useRef<Turn[]>([]);
  useEffect(() => {
    const arrived = hasNewOutput(previous.current, p.turns);
    const sentNew = p.turns.length > previous.current.length;
    previous.current = p.turns;
    if ((atBottom.current || sentNew) && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
      atBottom.current = true;
    } else if (arrived) setNewText(true);
  }, [p.turns]);
  useEffect(() => {
    if (p.outgoing && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
      atBottom.current = true;
    }
  }, [p.outgoing]);
  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={box}
        className="h-full overflow-y-auto"
        onScroll={() => {
          const el = box.current!;
          atBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (atBottom.current) setNewText(false);
        }}
      >
        {!p.turns.length && !p.loading && !p.outgoing ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            {/* One line and at most two quiet suggestions (P-17, P-25). */}
            {p.intro ? <div className="mb-4 grid size-12 place-items-center rounded-2xl bg-brand-50 text-2xl text-brand-700"><Icon name="message" /></div>
              : <img src={study} alt="" width="138" height="94" className="mb-4" />}
            <h2 className="text-lg font-semibold tracking-tight text-slate-900">{p.readingCompanion ? "What caught your attention?" : p.intro?.text ?? "Ask about this page."}</h2>
            <div className="mt-4 flex max-w-md flex-wrap justify-center gap-2">
              {suggestions.slice(0, 2).map(({ label, text }, index) => (
                <button
                  key={label}
                  className="btn btn-secondary whitespace-normal pointer-coarse:min-h-11"
                  onClick={() => p.suggest(text)}
                >
                  {!p.intro && !p.readingCompanion && <NotebookGlyph name={index ? "check" : "explain"} className="text-base text-brand-700" />}
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-[48rem] space-y-8 px-4 py-6">
            {p.turns.map((t, i) => (
              <Message
                key={t.jobId}
                turn={t}
                fromIpad={!!p.fromIpad?.has(t.jobId)}
                notebookId={p.notebookId}
                sections={p.sections}
                action={p.action}
                edit={p.edit}
                fork={p.fork}
                queued={queuedAfterPrevious(t, p.turns)}
                last={i === p.turns.length - 1}
                modelLabel={p.modelLabel(t)}
                accounts={p.accounts}
                cost={turnCost(p.turns, i, p.priceOf(t))}
              />
            ))}
            {p.outgoing && <OutgoingTurn o={p.outgoing} />}
          </div>
        )}
        <span className="sr-only" aria-live="polite">
          {p.turns.filter((t) => t.status === "done").length} replies finished
        </span>
      </div>
      {newText && (
        <button
          aria-label="Scroll to the new text"
          className="absolute bottom-3 left-1/2 flex h-8 -translate-x-1/2 items-center gap-1 rounded-full border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 shadow-lift"
          onClick={() => {
            box.current!.scrollTop = box.current!.scrollHeight;
            atBottom.current = true;
            setNewText(false);
          }}
        >
          <Icon name="arrowDown" /> New text
        </button>
      )}
    </div>
  );
}

const kb = (chars: number) => (chars >= 1_000_000 ? `${(chars / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(chars / 1000))} KB`);

/** The question as sent, at once, with what is happening to it until its turn comes back (performance plan 2.1). */
function OutgoingTurn({ o }: { o: Outgoing }) {
  const stage =
    o.stage === "context"
      ? `Gathering the page${o.files ? ` and ${o.files} attachment${o.files === 1 ? "" : "s"}` : ""}…`
      : `Sending${o.bytes ? ` (${kb(o.bytes)})` : ""}…`;
  return (
    <article className="space-y-3" data-outgoing-turn>
      {o.question && (
        <div className="flex flex-col items-end gap-1">
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl bg-slate-100 px-4 py-2.5 text-base leading-6 text-slate-900 opacity-80">{o.question}</div>
        </div>
      )}
      <p role="status" className="chat-thinking flex items-center gap-2 text-sm text-slate-500">
        <span className="chat-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        {stage}
      </p>
    </article>
  );
}
