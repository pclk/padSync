import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { InlineError } from "../Quiet";
import type { CatalogAccount, Turn } from "@/lib/chat-types";
import type { SectionEntity } from "@/lib/types";
import { editNeedsFork } from "@/lib/chat-ui";
import { formatUsd, type turnCost } from "@/lib/chat-cost";
import { VOICE_PATH_RE } from "@/lib/context";
import { renderChatMarkdown, renderMarkdown } from "@/lib/markdown";
import { WIDGET_HEIGHT, WIDGET_MAX_HEIGHT, WIDGET_THEME } from "@/lib/widget";
import { ReturnedFiles } from "@/components/ReturnedFiles";
import { LatencyTrace, useIsMac } from "./LatencyTrace";
import { SubagentCards } from "./Subagents";
import { Differences } from "./Differences";
import { markDifferences, splitDifferences } from "@/lib/differences";
import { markCitations, openCitation, splitCitations } from "@/lib/citations";
import { splitEvidenceCheck, splitSourceComparison } from "@/lib/evidence-check";
import { EvidenceCheckCard, SourceComparisonCard } from "./EvidenceCards";
import { HintCard } from "./HintCard";
import { HINTS_FENCE, splitHintLadder } from "@/lib/hints";
import { planById, splitMoves } from "@/lib/solution-plan";
import { splitFigures } from "@/lib/figures";
import { FigureCard } from "./FigureCard";
import { dialoguePartsOf } from "@/lib/dialogue";
import { Icon, type IconName } from "../Icons";

function Action({ icon, label, onClick, done }: { icon: IconName; label: string; onClick(): void; done?: boolean }) {
  return (
    <button aria-label={label} title={label} className="icon-btn h-7 w-7 rounded-lg text-base pointer-coarse:h-10 pointer-coarse:w-10 pointer-coarse:text-base" onClick={onClick}>
      <Icon name={done ? "tick" : icon} />
    </button>
  );
}

/** Copy with a brief tick. */
function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return [
    copied,
    (text) =>
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1500);
      }),
  ];
}

/** Seconds from the agent starting to its answer beginning (bridge stamps, one clock); null if unknown. */
export function thoughtSeconds(trace: Turn["trace"]): number | null {
  const start = trace?.["bridge.agent_spawn"];
  const answer = trace?.["bridge.answer_start"];
  return start !== undefined && answer !== undefined && answer > start ? Math.max(1, Math.round((answer - start) / 1000)) : null;
}

/**
 * The agent's thinking: streams in grey while it thinks, then folds into a "Thought for N s" line
 * above the answer that opens to reread it.
 */
function Thinking({ turn: t, live }: { turn: Turn; live: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Follow the newest thinking while it streams.
  useEffect(() => {
    if (live && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [live, t.thinking]);
  // Formatted only when shown: a folded thinking block costs nothing (and streams block by block).
  const shown = live || open;
  const html = useMemo(() => (shown && t.thinking ? renderMarkdown(t.thinking, { streaming: live }) : ""), [shown, live, t.thinking]);
  if (!t.thinking) return null;
  const text = <div className="prose-pad chat-prose chat-thinking-text break-words" dangerouslySetInnerHTML={{ __html: html }} />;
  if (live)
    return (
      <div ref={box} className="max-h-56 overflow-y-auto border-l-2 border-slate-200 pl-3">
        {text}
      </div>
    );
  const secs = thoughtSeconds(t.trace);
  return (
    <div>
      <button className="-ml-1 flex items-center gap-1 rounded-lg px-1 py-0.5 text-xs text-slate-500 hover:text-slate-800" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "chevronRight"} />
        {secs ? `Thought for ${secs} s` : "Thinking"}
      </button>
      {open && <div className="mt-1 border-l-2 border-slate-200 pl-3">{text}</div>}
    </div>
  );
}

function sameCost(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a as Record<string, unknown>);
  const kb = Object.keys(b as Record<string, unknown>);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if ((a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]) return false;
  }
  return true;
}

/** A turn re-renders only when something it shows changed: not on each keystroke in the composer. */
export const Message = memo(MessageView, (a, b) =>
  a.turn === b.turn && a.fromIpad === b.fromIpad && a.notebookId === b.notebookId && a.sections === b.sections && a.last === b.last && a.action === b.action &&
  a.edit === b.edit && a.fork === b.fork && a.queued === b.queued && a.modelLabel === b.modelLabel && a.accounts === b.accounts &&
  sameCost(a.cost, b.cost));

function MessageView({
  turn: t,
  fromIpad,
  notebookId,
  sections,
  action,
  last,
  edit,
  fork,
  queued,
  modelLabel,
  accounts,
  cost,
}: {
  turn: Turn;
  /** Asked on the iPad and sent here: a quiet mark says so (P-46). */
  fromIpad?: boolean;
  notebookId: string;
  sections: SectionEntity[];
  last: boolean;
  action(kind: string, turn: Turn): void;
  edit(turn: Turn, question: string): Promise<void>;
  fork(turn: Turn, question: string): Promise<void>;
  queued: boolean;
  modelLabel: string;
  accounts: CatalogAccount[];
  /** What this turn would cost on the API; null when the model has no known price. */
  cost: ReturnType<typeof turnCost>;
}) {
  const [editing, setEditing] = useState(false);
  const [question, setQuestion] = useState(t.question);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copiedQ, copyQ] = useCopied();
  const [copiedA, copyA] = useCopied();
  const isMac = useIsMac();
  const [tracing, setTracing] = useState(false);
  // Touch screens can't hover: a tap on your message shows its actions instead.
  const [revealed, setRevealed] = useState(false);
  async function save() {
    setSaving(true);
    setError("");
    setConflict(false);
    try {
      await edit(t, question);
      setEditing(false);
    } catch (error) {
      setError((error as Error).message);
      setConflict(editNeedsFork(error));
    } finally {
      setSaving(false);
    }
  }
  async function startFork() {
    setSaving(true);
    try {
      await fork(t, question);
      setEditing(false);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const body = useRef<HTMLDivElement>(null);
  // Points where the models differed come in a block at the end of the reply: shown apart, marked in it.
  // Citations come in a block at its end too (FT-017): `[cite:c1]` in the text becomes a chip that
  // opens the source beside the chat.
  const dialogue = t.options.dialogue ? dialoguePartsOf(t.output, t.options.dialogueVisual) : null;
  const reading = dialogue ? dialogue.reference ?? "" : t.output;
  const { text: cited, anchors } = useMemo(() => splitCitations(reading), [reading]);
  // A check against course evidence (FT-028) and a comparison of disagreeing sources (FT-029) too.
  const { text: checkedText, findings } = useMemo(() => splitEvidenceCheck(cited), [cited]);
  const { text: compared, comparison } = useMemo(() => splitSourceComparison(checkedText), [checkedText]);
  // Figures from the course's documents (lib/figures.ts): cards under the reply, not text in it.
  const { text: figured, figures } = useMemo(() => splitFigures(compared), [compared]);
  const { text: differedFull, points } = useMemo(() => splitDifferences(figured), [figured]);
  // The tutor's unspoken note of the key moves made (solution-plan.ts): shown as the card's pills, not as text.
  const { text: differed, done: movesDone } = useMemo(() => splitMoves(differedFull), [differedFull]);
  // A hint (FT-031): its ladder is shown a rung at a time; the rest of the reply as usual.
  const hintTurn = !!t.context?.label?.startsWith("Hint ·") || t.output.includes("```" + HINTS_FENCE);
  const running = t.status === "running";
  const { text: reply, ladder } = useMemo(() => (hintTurn ? splitHintLadder(differed, { streaming: running }) : { text: differed, ladder: null }), [hintTurn, differed, running]);
  // A problem's hidden solution plan, when this device has it: the card's key moves.
  const planSection = t.context?.sectionIds?.length === 1 ? t.context.sectionIds[0] : null;
  const wantsPlan = hintTurn || movesDone.length > 0;
  const plan = useMemo(() => (planSection && wantsPlan ? planById(planSection) : null), [planSection, wantsPlan]);
  useEffect(() => {
    const root = body.current;
    if (!root || !anchors.size || t.status === "running") return;
    const chips = markCitations(root, anchors);
    const open = (e: Event) => {
      const b = (e.target as Element).closest<HTMLButtonElement>("button[data-cite]");
      const a = b && anchors.get(b.dataset.cite!);
      if (a) openCitation(a, "chat");
    };
    root.addEventListener("click", open);
    return () => {
      root.removeEventListener("click", open);
      for (const b of chips) b.replaceWith(`[cite:${b.dataset.cite}]`);
    };
  }, [anchors, reply, t.status]);
  const [openPoint, setOpenPoint] = useState<number | null>(null);
  useEffect(() => {
    const root = body.current;
    if (!root || !points.length) return;
    const marks = markDifferences(root, points);
    const open = (e: Event) => {
      const m = (e.target as Element).closest<HTMLElement>("mark[data-difference]");
      if (!m || (e instanceof KeyboardEvent && e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      const i = Number(m.dataset.difference);
      setOpenPoint(i);
      document.getElementById(`difference-${i}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    root.addEventListener("click", open);
    root.addEventListener("keydown", open);
    return () => {
      root.removeEventListener("click", open);
      root.removeEventListener("keydown", open);
      for (const m of marks) m.replaceWith(...m.childNodes);
    };
  }, [points, reply]);
  const isStreaming = t.status === "running";
  useEffect(() => {
    if (isStreaming) return;
    const buttons: HTMLButtonElement[] = [];
    body.current?.querySelectorAll("pre").forEach((pre) => {
      const b = document.createElement("button");
      b.textContent = "Copy";
      b.className = "chat-code-copy";
      b.setAttribute("aria-label", "Copy code");
      b.onclick = () => {
        void navigator.clipboard
          .writeText(pre.querySelector("code")?.textContent ?? "")
          .then(() => {
            b.textContent = "Copied";
            setTimeout(() => (b.textContent = "Copy"), 1500);
          });
      };
      pre.append(b);
      buttons.push(b);
    });
    return () => buttons.forEach((b) => b.remove());
  }, [t.output, isStreaming]);
  // Interactive blocks (lib/widget.ts): each frame takes the height its page reports, follows the
  // app's theme, and has Reset (run it again) and Code (show what it runs).
  useEffect(() => {
    if (isStreaming) return;
    const root = body.current;
    if (!root) return;
    const frames = () => [...root.querySelectorAll<HTMLIFrameElement>("figure[data-widget] iframe")];
    if (!frames().length) return;
    const theme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    const tell = (f: HTMLIFrameElement) => f.contentWindow?.postMessage({ type: WIDGET_THEME, theme: theme() }, "*");
    const loaded = (e: Event) => tell(e.currentTarget as HTMLIFrameElement);
    // Told now too, in case a frame finished loading before this ran.
    frames().forEach((f) => {
      f.addEventListener("load", loaded);
      tell(f);
    });
    const sized = (e: MessageEvent) => {
      if (e.data?.type !== WIDGET_HEIGHT || typeof e.data.height !== "number") return;
      const f = frames().find((x) => x.contentWindow === e.source);
      if (f) f.style.height = `${Math.min(WIDGET_MAX_HEIGHT, Math.max(48, Math.ceil(e.data.height)))}px`;
    };
    window.addEventListener("message", sized);
    const themed = new MutationObserver(() => frames().forEach(tell));
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const click = (e: MouseEvent) => {
      const b = (e.target as Element).closest<HTMLButtonElement>("button[data-widget-action]");
      const fig = b?.closest("figure[data-widget]");
      if (!b || !fig) return;
      if (b.dataset.widgetAction === "code") {
        const src = fig.querySelector<HTMLElement>(".chat-widget-source");
        if (!src) return;
        src.hidden = !src.hidden;
        b.setAttribute("aria-expanded", String(!src.hidden));
      } else {
        const f = fig.querySelector("iframe");
        // Setting srcdoc again reloads the page from scratch.
        if (f) f.srcdoc = f.srcdoc;
      }
    };
    root.addEventListener("click", click);
    return () => {
      frames().forEach((f) => f.removeEventListener("load", loaded));
      window.removeEventListener("message", sized);
      themed.disconnect();
      root.removeEventListener("click", click);
    };
  }, [t.output, isStreaming]);
  const active = ["queued", "running", "uploading"].includes(t.status);
  const finished = ["done", "error", "cancelled"].includes(t.status);
  const voice = t.attachments.some((a) => VOICE_PATH_RE.test(a.path));
  const sectionNames = t.context?.sectionIds
    .map((id) => sections.find((section) => section.id === id)?.data.title ?? "Unavailable section")
    .join(", ");
  let status: ReactNode = null;
  if (active && !t.output)
    status = (
      <p role="status" className="chat-thinking flex items-center gap-2 text-sm text-slate-500">
        <span className="chat-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        {queued
          ? "Queued after the previous reply"
          : t.status === "uploading"
            ? voice ? "Uploading the recording…" : "Uploading attachments…"
            : t.status === "running"
              // A voice message's words come back from the Mac first (performance plan 2.7).
              ? voice && !t.question.trim() ? "Transcribing…" : "Thinking…"
              : "Waiting for the Mac…"}
        {!queued && <Elapsed since={t.createdAt} />}
      </p>
    );
  return (
    <article className="space-y-3">
      {/* You, or the Mac handing background sub-agents' answers back to the lead */}
      {t.options.followup ? (
        <p className="flex items-center justify-center gap-1.5 text-xs text-slate-500">
          <Icon name="layers" /> {t.question}
        </p>
      ) : (
        <div className="group/user flex flex-col items-end gap-1">
          {fromIpad && (
            <p data-from-ipad className="flex items-center gap-1 text-xs text-slate-500">
              <Icon name="tablet" /> From your iPad
            </p>
          )}
          {(t.attachments.length > 0 || t.context) && (
            <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
              {t.context && t.context.scope !== "none" && (
                <details className="text-xs">
                  <summary
                    title={sectionNames}
                    className="flex cursor-pointer list-none items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-slate-500 hover:bg-slate-50"
                  >
                    <Icon name="layers" /> {t.context.label}
                  </summary>
                  <p className="mt-1 max-w-xs rounded-lg bg-slate-50 p-2 text-slate-600">
                    {t.context.scope} · {sectionNames || "no sections"} · {t.context.bytes.toLocaleString()} bytes · ~{t.context.tokens.toLocaleString()} tokens
                    {cost && ` · ~${formatUsd(cost.input)} input on the API`}
                  </p>
                </details>
              )}
              {t.attachments.map((a) => (
                <span key={a.path} className="flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-500">
                  {VOICE_PATH_RE.test(a.path) ? (
                    <>
                      <Icon name="mic" /> Voice message
                    </>
                  ) : (
                    <>
                      <Icon name="paperclip" /> {a.path}
                    </>
                  )}
                </span>
              ))}
            </div>
          )}
          {editing ? (
            <div className="w-full max-w-[85%] space-y-2 rounded-3xl bg-slate-100 p-3">
              <textarea
                aria-label="Edit message"
                autoFocus
                className="field min-h-24 resize-y"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditing(false);
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (question.trim()) void save();
                  }
                }}
              />
              {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
              <div className="flex justify-end gap-2">
                {conflict && (
                  <button className="btn btn-secondary btn-sm" disabled={saving} onClick={() => void startFork()}>
                    Start a fork with this draft
                  </button>
                )}
                <button className="btn btn-ghost btn-sm" disabled={saving} onClick={() => setEditing(false)}>
                  Cancel
                </button>
                <button className="btn btn-primary btn-sm" disabled={saving || !question.trim()} onClick={() => void save()}>
                  Send
                </button>
              </div>
            </div>
          ) : (
            <div
              className="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl bg-slate-100 px-4 py-2.5 text-base leading-6 text-slate-900"
              onClick={() => {
                if (window.matchMedia("(hover: none)").matches && !window.getSelection()?.toString()) setRevealed(!revealed);
              }}
            >
              {t.question ||
                (voice && (
                  <span className="flex items-center gap-2 text-slate-500">
                    <Icon name="mic" className={active ? "animate-pulse motion-reduce:animate-none" : ""} />
                    {active ? "Transcribing your voice message…" : "Voice message (not transcribed)"}
                  </span>
                ))}
            </div>
          )}
          {!editing && (
            <div className={`flex items-center gap-0.5 transition-opacity focus-within:opacity-100 group-hover/user:opacity-100 ${revealed ? "" : "opacity-0 pointer-coarse:hidden"}`}>
              <time className="px-1 text-xs text-slate-400" dateTime={t.createdAt}>
                {new Date(t.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              </time>
              <Action icon="edit" label="Edit and resend" onClick={() => {
                setQuestion(t.question);
                setEditing(true);
              }} />
              <Action icon="copy" label="Copy message" done={copiedQ} onClick={() => copyQ(t.question)} />
            </div>
          )}
        </div>
      )}

      {/* Assistant */}
      <div className="group/reply flex gap-3">
        <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-slate-200 text-sm ${active ? "text-brand-600" : "text-slate-500"}`}>
          <Icon name="sparkles" className={active ? "animate-pulse motion-reduce:animate-none" : ""} />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex items-baseline gap-2 text-xs">
            <span className="font-medium text-slate-700">{modelLabel}</span>
            {t.options.effort && <span className="text-slate-400">{t.options.effort}</span>}
            {t.status === "cancelled" && <span className="text-slate-400">· stopped</span>}
            {cost && (
              <span
                className="ml-auto tabular-nums text-slate-400"
                title={`If sent to the API: ~${cost.tokens.input.toLocaleString()} input tokens (this thread so far, the question, context and attachments)${
                  t.output ? ` + ~${cost.tokens.output.toLocaleString()} output tokens` : ""
                }. Estimated at ~4 characters a token, at API list prices.`}
              >
                ~{formatUsd(cost.input)} in
                {finished && t.output && ` · ~${formatUsd(cost.total)} total`}
              </span>
            )}
          </div>
          {status}
          {/* Thinking folds into one line even while it streams (P-09); it opens on a click. */}
          <Thinking turn={t} live={false} />
          {dialogue?.spoken && (
            <details className="my-2 rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-700" open={!dialogue.reference}>
              <summary className="cursor-pointer font-medium">Spoken reply</summary>
              <p className="mt-2 whitespace-pre-wrap leading-relaxed">{dialogue.spoken}</p>
            </details>
          )}
          {dialogue?.reference && <h4 className="mt-4 text-xs font-semibold text-slate-500">Visual reference</h4>}
          {reading && (reply || !hintTurn) && (
            <div
              ref={body}
              className="prose-pad chat-prose break-words"
              dangerouslySetInnerHTML={{ __html: renderChatMarkdown(reply, { streaming: t.status === "running" }) }}
            />
          )}
          {t.status === "running" && t.output && <span className="chat-caret" aria-hidden="true" />}
          {(ladder || plan) && !running && <HintCard key={t.jobId} ladder={ladder} plan={plan} done={movesDone} />}
          {figures.length > 0 && !running && figures.map((f) => <FigureCard key={f.image} jobId={t.jobId} figure={f} citeLabel={f.cite ? anchors.get(f.cite)?.label : undefined} />)}
          {findings.length > 0 && t.status !== "running" && <EvidenceCheckCard findings={findings} notebookId={notebookId} />}
          {comparison && t.status !== "running" && <SourceComparisonCard comparison={comparison} />}
          {points.length > 0 && t.status !== "running" && (
            <Differences points={points} subtasks={t.subtasks ?? []} accounts={accounts} leadLabel={modelLabel} open={openPoint} onOpen={setOpenPoint} />
          )}
          {!!t.subtasks?.length && <SubagentCards jobId={t.jobId} subtasks={t.subtasks} accounts={accounts} />}
          {t.error && (
            <InlineError message={t.error.split("\n")[0]} detail={t.error} />
          )}
          {t.resultFiles.some((f) => !f.path.startsWith("visual/")) && (
            <ReturnedFiles jobId={t.jobId} notebookId={notebookId} count={t.resultFiles.filter((f) => !f.path.startsWith("visual/")).length} />
          )}
          <div className={`-ml-1.5 flex items-center gap-0.5 transition-opacity ${last || active || t.status === "error" ? "" : "opacity-0 focus-within:opacity-100 group-hover/reply:opacity-100 pointer-coarse:opacity-100"}`}>
            {active && (
              <button className="btn btn-ghost btn-sm" onClick={() => action("stop", t)}>
                <Icon name="stop" /> Stop
              </button>
            )}
            {t.status === "error" && (
              <button className="btn btn-secondary btn-sm" onClick={() => action("retry", t)}>
                <Icon name="refresh" /> Retry
              </button>
            )}
            {finished && t.output && <Action icon="copy" label="Copy reply" done={copiedA} onClick={() => copyA(reply)} />}
            {last && finished && <Action icon="refresh" label="Regenerate" onClick={() => action("regenerate", t)} />}
            {isMac && <Action icon="activity" label={tracing ? "Hide latency trace" : "Latency trace"} onClick={() => setTracing(!tracing)} />}
            {finished && (
              <time className="px-1 text-xs text-slate-400" dateTime={t.updatedAt}>
                {new Date(t.finishedAt ?? t.updatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              </time>
            )}
          </div>
          {isMac && tracing && <LatencyTrace turn={t} />}
        </div>
      </div>
    </article>
  );
}

/** Seconds since the turn was sent, so a slow start reads as progress, not a freeze (performance plan 2.1). */
function Elapsed({ since }: { since: string }) {
  const start = Date.parse(since);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const secs = Math.floor((now - start) / 1000);
  return Number.isFinite(secs) && secs >= 2 ? <span className="tabular-nums text-slate-400">{secs} s</span> : null;
}
