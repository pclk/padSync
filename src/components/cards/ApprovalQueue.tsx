import { useEffect, useMemo, useRef, useState } from "react";
import { cardChecks, cardRow, saveCards } from "@/lib/cards";
import { startConceptCards } from "@/lib/concept-cards";
import type { CardData, CardEntity } from "@/lib/types";
import { CardText, ClozeText, MistakeWork } from "./CardFace";
import { promptSnippet, RemoteStatus, useCardDisplay } from "./CardRemote";

// The approval queue (docs/developer/11-studying.md), after Anki Card Studio's Review: generated cards wait here as
// pending until approved (then they're scheduled) or excluded. One card at a time, with its source,
// why it was made, the checks it fails and the weekly check's verdict. Keys: D approve, Q exclude,
// W request a change (then W to type, F "I don't understand", S "something is broken"), R reset,
// ← → move, E edit, Z undo. On a touch screen, swipe right to approve and left to exclude; with the
// phone remote (CardRemote), swipe on the phone while the card shows large here.

export type View = "pending" | "requests" | "recheck" | "warnings" | "approved" | "excluded";
const VIEWS: Record<View, string> = { pending: "To review", requests: "Change requests", recheck: "Re-check", warnings: "With warnings", approved: "Approved", excluded: "Excluded" };
const status = (c: CardEntity) => c.data.status ?? "approved";
export const inView = (c: CardEntity, v: View) =>
  // A card the AI is still drafting from a mistake (FT-018) has nothing to approve yet.
  c.data.drafting ? false
  : v === "pending" ? status(c) === "pending" && !c.data.feedback
  : v === "requests" ? status(c) === "pending" && !!c.data.feedback
  : v === "recheck" ? status(c) === "pending" && !!c.data.revisionOf && !c.data.feedback
  : v === "warnings" ? status(c) === "pending" && !!c.data.warnings?.length
  : status(c) === v;

export const QUICK = { f: "I don't understand this card: explain it better or split it.", s: "Something is broken in this card (formatting, maths or the source)." };

/** Saves a decision on a card as it was shown; refuses if another device changed it meanwhile. */
export async function decideCard(c: CardEntity, data: Partial<CardData>) {
  const current = await cardRow(c.id);
  if (!current || current.deleted || current.hlc !== c.hlc) throw new Error("This card changed on another device. Look at its latest version.");
  await saveCards([{ ...c, data: { ...c.data, ...data } }]);
}

export function ApprovalQueue({ cards, large = false, initialCard, requests: showRequests, onCurrent }: {
  cards: CardEntity[]; large?: boolean; initialCard?: string | null; requests?: boolean; onCurrent?(card: CardEntity | null): void;
}) {
  const [view, setView] = useState<View>(() => {
    if (showRequests) return "requests";
    const selected = cards.find(c => c.id === initialCard);
    return (selected && (Object.keys(VIEWS) as View[]).find(v => inView(selected, v))) || "pending";
  });
  const [concept, setConcept] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<{ before: CardEntity; label: string } | null>(null);
  const list = useMemo(() => cards.filter((c) => inView(c, view) && (!concept || c.data.concept === concept)).sort((a, b) => (a.data.concept ?? "").localeCompare(b.data.concept ?? "", undefined, { numeric: true })), [cards, view, concept]);
  const [at, setAt] = useState(() => Math.max(0, list.findIndex(c => c.id === initialCard)));
  const index = Math.min(at, Math.max(0, list.length - 1));
  const card = list[index];
  useEffect(() => onCurrent?.(card ?? null), [card, onCurrent]);
  const counts = useMemo(() => Object.fromEntries((Object.keys(VIEWS) as View[]).map((v) => [v, cards.filter((c) => inView(c, v)).length])) as Record<View, number>, [cards]);
  const requests = cards.filter((c) => inView(c, "requests"));
  const concepts = [...new Set(cards.filter((c) => c.data.status).map((c) => c.data.concept).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 4000);
    return () => clearTimeout(t);
  }, [undo]);

  /** Saves a decision; the card leaves this view, so the next one takes its place. */
  const decide = async (c: CardEntity, data: Partial<CardData>, label: string) => {
    await decideCard(c, data);
    setUndo({ before: c, label });
  };
  const restore = async () => {
    if (!undo) return;
    await saveCards([undo.before]);
    setUndo(null);
  };
  useCardDisplay(
    card ? null : { stage: "done", title: VIEWS[view], snippet: "Nothing to approve here.", labels: undo ? { undo: "Undo" } : {} },
    view,
    (action) => { if (action === "undo") void restore(); },
  );

  return (
    <div className={`mx-auto space-y-4 p-4 ${large ? "max-w-6xl" : "max-w-3xl"}`} data-approval>
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Queue" className="flex flex-wrap gap-1">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <button key={v} role="tab" aria-selected={view === v} className={`rounded-lg px-2.5 py-1 text-sm pointer-coarse:min-h-10 ${view === v ? "bg-slate-900 text-white" : "bg-white text-slate-600 hover:bg-slate-100"}`} onClick={() => { setView(v); setAt(0); }}>
              {VIEWS[v]} <span className="tabular-nums opacity-70">{counts[v]}</span>
            </button>
          ))}
        </div>
        {concepts.length > 1 && (
          <select aria-label="Concept" className="field ml-auto w-auto" value={concept} onChange={(e) => { setConcept(e.target.value); setAt(0); }}>
            <option value="">All concepts</option>
            {concepts.map((c) => <option key={c}>{c}</option>)}
          </select>
        )}
        <RemoteStatus />
      </div>
      {requests.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-sm">
          <span className="flex-1 text-blue-900">{requests.length} change request{requests.length === 1 ? "" : "s"} waiting. The revised cards come back here to re-check, with what changed.</span>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={async () => {
            setBusy(true);
            setMessage("");
            try {
              for (const id of new Set(requests.map((c) => c.notebookId))) await startConceptCards(id, "week", "revise");
              setMessage("Sent. The revised cards will appear under Re-check.");
            } catch (e) {
              setMessage((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}>Send to the AI</button>
        </div>
      )}
      {message && <p role="status" className="text-sm text-slate-600">{message}</p>}
      {card ? (
        <Candidate
          key={card.id + card.hlc}
          card={card}
          position={`${index + 1} / ${list.length}`}
          view={VIEWS[view]}
          large={large}
          canUndo={!!undo}
          prev={() => setAt(Math.max(0, index - 1))}
          next={() => setAt(Math.min(list.length - 1, index + 1))}
          decide={(data, label) => decide(card, data, label)}
          undo={() => void restore()}
        />
      ) : (
        <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-slate-500">
          {view === "pending" ? "Nothing waiting. Make cards from a concept's section (Study strip → Make cards), or check a week's cards from its Review section." : "No cards here."}
        </p>
      )}
      {undo && (
        <div role="status" className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full bg-slate-900 px-4 py-2 text-sm text-white shadow-lift">
          {undo.label}
          <button className="font-semibold underline" onClick={() => void restore()}>Undo</button>
        </div>
      )}
    </div>
  );
}

function Candidate(p: { card: CardEntity; position: string; view: string; large: boolean; canUndo: boolean; prev(): void; next(): void; decide(data: Partial<CardData>, label: string): Promise<void>; undo(): void }) {
  const { card } = p;
  const [front, setFront] = useState(card.data.front);
  const [back, setBack] = useState(card.data.back);
  const [edit, setEdit] = useState(false);
  const [menu, setMenu] = useState(false);
  const [typing, setTyping] = useState(false);
  const [feedback, setFeedback] = useState(card.data.feedback ?? "");
  const [error, setError] = useState("");
  const [dx, setDx] = useState(0);
  const busy = useRef(false);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const edited = front !== card.data.front || back !== card.data.back;
  const checks = cardChecks({ ...card.data, front, back });
  const verdicts = card.data.warnings ?? [];

  const run = async (data: Partial<CardData>, label: string) => {
    if (busy.current) return;
    busy.current = true;
    setError("");
    try {
      await p.decide({ ...data, ...(edited ? { front, back } : {}) }, label);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busy.current = false;
    }
  };
  const approve = () => run({ status: "approved", feedback: undefined, revisionOf: undefined }, "Approved");
  const exclude = () => run({ status: "excluded", feedback: undefined }, "Excluded");
  const request = (text: string) => text.trim() && run({ status: "pending", feedback: text.trim() }, "Change requested");

  // The phone remote: right approves, left excludes. Not while you're editing or typing a request here.
  useCardDisplay(
    edit || typing || menu ? null : {
      stage: "approve",
      title: `${p.view} · ${p.position}`,
      badge: card.data.revisionOf ? { text: "Revised", tone: "info" } : verdicts.length || checks.length ? { text: "Warnings", tone: "hard" } : undefined,
      snippet: promptSnippet({ ...card.data, front }, null),
      labels: { left: "Exclude", right: edited ? "Save and approve" : "Approve", ...(p.canUndo ? { undo: "Undo" } : {}) },
    },
    card.id + card.hlc,
    (action) => {
      if (action === "undo") p.undo();
      else if (action === "right") void approve();
      else if (action === "left") void exclude();
    },
  );

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]') || e.repeat || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest?.("input,textarea,select,[contenteditable=true]")) return;
      const k = e.key.toLowerCase();
      if (menu) {
        if (k === "w") { setTyping(true); setMenu(false); }
        else if (k === "f") void request(QUICK.f);
        else if (k === "s") void request(QUICK.s);
        else if (k === "escape") setMenu(false);
        else return;
        e.preventDefault();
        return;
      }
      if (k === "d") void approve();
      else if (k === "q") void exclude();
      else if (k === "w") setMenu(true);
      else if (k === "r") { setFront(card.data.front); setBack(card.data.back); setFeedback(""); setEdit(false); }
      else if (k === "e") setEdit((x) => !x);
      else if (k === "z") p.undo();
      else if (e.key === "ArrowLeft") p.prev();
      else if (e.key === "ArrowRight") p.next();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  return (
    <article
      className={`space-y-4 rounded-2xl border bg-white p-5 shadow-card transition-colors ${dx > 60 ? "border-emerald-400 bg-emerald-50" : dx < -60 ? "border-rose-400 bg-rose-50" : "border-slate-200"}`}
      style={{ transform: dx ? `translateX(${dx}px) rotate(${dx / 40}deg)` : undefined }}
      data-card={card.id}
      onTouchStart={(e) => { touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }; }}
      onTouchMove={(e) => {
        if (!touch.current || edit || typing) return;
        const x = e.touches[0].clientX - touch.current.x;
        if (Math.abs(x) > Math.abs(e.touches[0].clientY - touch.current.y)) setDx(x);
      }}
      onTouchEnd={() => {
        const x = dx;
        touch.current = null;
        setDx(0);
        if (x > 110) void approve();
        else if (x < -110) void exclude();
      }}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
        <button className="icon-btn h-8 w-8" aria-label="Previous card" onClick={p.prev}>‹</button>
        <span className="tabular-nums">{p.position}</span>
        <button className="icon-btn h-8 w-8" aria-label="Next card" onClick={p.next}>›</button>
        {card.data.concept && <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono">{card.data.concept}</span>}
        <span>{card.data.type === "cloze" ? "Cloze" : "Basic"}</span>
        {card.data.revisionOf && <span className="rounded bg-blue-100 px-1.5 py-0.5 font-medium text-blue-800">Re-check: revised as you asked</span>}
        <button className="btn btn-ghost btn-sm ml-auto" onClick={() => setEdit(!edit)}>{edit ? "Preview" : "Edit"} (E)</button>
      </div>

      {edit ? (
        <div className="space-y-2">
          <textarea className="field min-h-24 w-full font-mono text-sm" aria-label="Question" value={front} onChange={(e) => setFront(e.target.value)} />
          <textarea className="field min-h-24 w-full font-mono text-sm" aria-label="Answer" value={back} onChange={(e) => setBack(e.target.value)} />
        </div>
      ) : (
        <div className={`space-y-3 ${p.large ? "card-stage py-4" : ""}`}>
          {card.data.type === "cloze" ? <ClozeText text={front} n={null} revealed /> : <CardText text={front} className="text-lg" />}
          {(card.data.type !== "cloze" || back.trim()) && <div className="border-t border-slate-100 pt-3"><CardText text={back} /></div>}
        </div>
      )}

      {card.data.mistakeRef && <MistakeWork card={card.data} />}

      {card.data.revisionOf && (
        <details className="rounded-lg bg-slate-50 p-3 text-sm" open>
          <summary className="cursor-pointer font-medium text-slate-600">Before the change</summary>
          <div className="mt-2 space-y-2 text-slate-500 line-through decoration-slate-300">
            <CardText text={card.data.revisionOf.front} />
            <CardText text={card.data.revisionOf.back} />
          </div>
        </details>
      )}
      {card.data.source?.quote && (
        <blockquote className="border-l-2 border-slate-300 pl-3 text-sm text-slate-600">
          <CardText text={card.data.source.quote} />
          {card.data.source.cite && <footer className="mt-1 text-xs text-slate-400">— {card.data.source.cite}</footer>}
        </blockquote>
      )}
      {card.data.why && <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700"><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Why this card</p><CardText text={card.data.why} /></div>}
      {(verdicts.length > 0 || checks.length > 0) && (
        <ul className="space-y-1 text-sm">
          {verdicts.map((w, i) => <li key={`v${i}`} className={/^error/i.test(w) ? "text-rose-700" : "text-amber-800"}>{w}</li>)}
          {checks.map((w, i) => <li key={`c${i}`} className="text-amber-800">Check: {w}</li>)}
        </ul>
      )}
      {card.data.feedback && !typing && <p className="rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">Your request: {card.data.feedback}</p>}

      <div className="flex flex-wrap gap-2">
        <button className="btn btn-secondary" onClick={() => void exclude()}>Exclude <kbd className="opacity-60">Q</kbd></button>
        <button className="btn btn-secondary" aria-expanded={menu} onClick={() => setMenu(!menu)}>Request change <kbd className="opacity-60">W</kbd></button>
        <button className="btn btn-primary" onClick={() => void approve()}>{edited ? "Save and approve" : "Approve"} <kbd className="opacity-60">D</kbd></button>
      </div>
      {menu && (
        <div role="menu" className="flex flex-wrap gap-2 rounded-xl border border-slate-200 p-2 text-sm">
          <button role="menuitem" className="btn btn-ghost btn-sm" onClick={() => { setTyping(true); setMenu(false); }}>Type what to change <kbd>W</kbd></button>
          <button role="menuitem" className="btn btn-ghost btn-sm" onClick={() => void request(QUICK.f)}>I don&rsquo;t understand this card <kbd>F</kbd></button>
          <button role="menuitem" className="btn btn-ghost btn-sm" onClick={() => void request(QUICK.s)}>Something is broken <kbd>S</kbd></button>
        </div>
      )}
      {typing && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void request(feedback); }}>
          <textarea autoFocus className="field min-h-20 w-full" aria-label="What should change" placeholder="What should change?" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
          <div className="flex gap-2">
            <button className="btn btn-primary btn-sm" disabled={!feedback.trim()}>Request change</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTyping(false)}>Cancel</button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
    </article>
  );
}
