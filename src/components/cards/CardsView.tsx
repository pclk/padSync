import "@/lib/rich-styles";
import { useLiveQuery } from "dexie-react-hooks";
import { courseOf, courseStudy, studyForCards } from "@/lib/study";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  cardBundle,
  cardNotebooks,
  cardRow,
  clozeNumbers,
  formatInterval,
  liveCards,
  newCard,
  notebookIdsWithCards,
  previewAnswers,
  putCardRows,
  RATINGS,
  saveCards,
  setCardTarget,
  stateId,
  type QueueItem,
  type Rating,
} from "@/lib/cards";
import { useStoredState } from "@/lib/hooks";
import { useCardStates } from "./useCardStates";
import { useCardRetention, useCardsPerDay } from "@/lib/settings";
import { liveSections } from "@/lib/store";
import type { CardData, CardEntity, CardStateData, CardStateEntity } from "@/lib/types";
import { ChatPanel } from "../chat/ChatPanel";
import type { ContextHandle } from "../chat/ContextPicker";
import { Icon } from "../Icons";
import { SyncBadge } from "../SyncBadge";
import { isGuest } from "@/lib/guest";
import { CardRemote, promptSnippet, RemoteStatus, useCardDisplay, usePhoneRemote } from "./CardRemote";
import { CardFace, CardText } from "./CardFace";
import { ApprovalQueue } from "./ApprovalQueue";
import { PhoneCards } from "./PhoneCards";
import { useReview } from "./useReview";
import { ReviewSettingsFields } from "./ReviewSettings";
import { cardsChatIntro, cardSnippet } from "./format";
import { CITATION_EVENT, type CitationAnchor, type CitationRequest } from "@/lib/citations";
import { CitationViewer } from "../CitationViewer";

// Mini ACS (docs/developer/11-studying.md): review due cards, or browse and edit them, with the chat beside you.
// The chat sees the card on screen and every card in view, and its changes come back as
// out/cards.json to review (CardChanges). /cards shows every notebook's cards; ?notebook=<id> one.

type Tab = "review" | "cards" | "approve";
/** Notebook text sent with the cards is cut here: enough for a week's Reference. */
const NOTES_CHARS = 200_000;

const typing = (e: KeyboardEvent) => e.target instanceof HTMLElement && e.target.matches("input, textarea, select, [contenteditable=true]");
/** A dialog (the chat's proposal review) has the keys. */
const modalOpen = () => !!document.querySelector('[aria-modal="true"]');

export default function CardsView() {
  const [params] = useSearchParams();
  return <CardsScreen key={params.toString()} params={params} />;
}

function CardsScreen({ params }: { params: URLSearchParams }) {
  const target = params.get("card");
  const navigate = useNavigate();
  const notebookId = params.get("notebook") ?? "";
  const [tab, setTab] = useState<Tab>(() => (params.get("tab") === "approve" ? "approve" : (params.get("tab") === "cards" || params.get("tab") === "browse") ? "cards" : "review"));
  const [written, setWritten] = useState<string | null>(null);
  const [retention, setRetention] = useCardRetention();
  const [newPerDay, setNewPerDay] = useCardsPerDay();
  // Review opens with the chat closed so the card has the room; the chat button toggles it on demand.
  const [chatOpen, setChatOpen] = useState(params.get("chat") === "1");
  // A card's citation, opened beside it (FT-017): the card stays as it was (revealed or not).
  const [citing, setCiting] = useState<CitationAnchor | null>(null);
  useEffect(() => {
    const open = (e: Event) => { const d = (e as CustomEvent<CitationRequest>).detail; if (d.origin === "card") setCiting(d.anchor); };
    window.addEventListener(CITATION_EVENT, open);
    return () => window.removeEventListener(CITATION_EVENT, open);
  }, []);
  const [current, setCurrent] = useState<CardEntity | null>(null);
  const chatIntro = useMemo(() => cardsChatIntro(!!notebookId), [notebookId]);

  const notebooks = useLiveQuery(cardNotebooks, []);
  const cards = useLiveQuery(() => liveCards(notebookId || undefined), [notebookId]);
  // Patched by the rows a grade, an undo or a sync changes, not reloaded whole on each grade.
  const states = useCardStates(notebookId);
  const notebook = notebooks?.find((n) => n.id === notebookId);
  const deckTitle = notebookId ? (notebook?.data.title ?? "Notebook") : "All cards";
  // Which notebooks have cards, from the index alone (not every card read and sorted).
  const withCards = useLiveQuery(notebookIdsWithCards, []);

  // Where new cards (and cards the chat adds) go: this notebook, or the card on screen's.
  useEffect(() => {
    setCardTarget({ notebookId: notebookId || current?.notebookId || "", sectionId: current?.notebookId === notebookId ? (current?.parentId ?? "") : "" });
  }, [notebookId, current]);

  const [withNotes, setWithNotes] = useStoredState("padsync.cards.withNotes", true);
  const currentRef = useRef(current);
  useEffect(() => {
    currentRef.current = current;
  });
  // Read when a message goes, so it sends the cards as they are then (edits included).
  const prepare: ContextHandle["prepare"] = useCallback(async () => {
    const all = await liveCards(notebookId || undefined);
    const cur = all.find((c) => c.id === currentRef.current?.id) ?? null;
    let notes: string | undefined;
    if (notebookId && withNotes) {
      const { sectionSource } = await import("@/lib/export");
      const secs = await liveSections(notebookId);
      notes = (`# ${deckTitle}\n\n` + (await Promise.all(secs.map((s) => sectionSource(s)))).join("\n\n---\n\n")).slice(0, NOTES_CHARS);
    }
    // The course's dialogue record, so "cards from my gaps" works (lib/study.ts).
    const course = notebookId ? await courseOf(notebookId) : null;
    const study = course ? studyForCards(await courseStudy(course.id), course) : undefined;
    const files = cardBundle({ deckTitle, cards: all, current: cur, notes, study, allowEdits: true });
    const bytes = files.reduce((n, f) => n + new TextEncoder().encode(f.text).length, 0);
    return {
      files,
      context: {
        scope: "cards",
        sectionIds: [],
        label: `${all.length} card${all.length === 1 ? "" : "s"}${notes ? " + notebook" : ""}${study ? " + dialogues" : ""}`,
        bytes,
        tokens: Math.round(bytes / 4),
      },
      options: { allowEdits: true },
    };
  }, [notebookId, deckTitle, withNotes]);

  const chip = (
    <div className="flex min-w-0 flex-1 items-center gap-2 px-1 text-xs text-slate-500">
      <Icon name="cards" className="shrink-0" />
      <span className="truncate">
        {current ? "This card" : "No card on screen"} + {cards?.length ?? 0} card{cards?.length === 1 ? "" : "s"}
      </span>
      {notebookId && (
        <label className="ml-auto flex shrink-0 items-center gap-1" title="Also send the notebook's page text and typed notes (for making new cards)">
          <input type="checkbox" checked={withNotes} onChange={(e) => setWithNotes(e.target.checked)} /> Notebook text
        </label>
      )}
    </div>
  );

  const scopeSelect = (
    <select
      aria-label="Cards from"
      className="h-9 min-w-0 max-w-[min(16rem,40vw)] truncate rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 pointer-coarse:h-11"
      value={notebookId}
      onChange={(event) => {
        const next = new URLSearchParams({ tab });
        if (event.target.value) next.set("notebook", event.target.value);
        if (chatOpen) next.set("chat", "1");
        navigate("/cards?" + next, { replace: true });
      }}
    >
      <option value="">All notebooks</option>
      {(notebooks ?? [])
        .filter((n) => n.id === notebookId || withCards?.has(n.id))
        .sort((a, b) => a.data.title.localeCompare(b.data.title))
        .map((n) => (
          <option key={n.id} value={n.id}>{n.data.title || "Untitled notebook"}</option>
        ))}
    </select>
  );

  // A phone reviews on its own, full screen (PhoneCards), and offers to be the remote (CardRemote)
  // when a Mac or iPad shows Cards. The Mac needs nothing turned on: it shows cards large while a
  // phone remote is here. Browse on a phone is this page's own layout.
  const handset = /iPhone|iPod|Android.*Mobile/i.test(navigator.userAgent) || window.matchMedia("(pointer: coarse) and (max-width: 600px)").matches;
  const [remote, setRemote] = useState(false);
  const phone = usePhoneRemote();
  if (remote && handset && !isGuest()) return <CardRemote close={() => setRemote(false)} />;
  // The deck's first card, from the empty Review tab: opened in Browse, ready to type.
  const firstCard = () => {
    const card = newCard(notebookId, "", { type: "basic" });
    setWritten(card.id);
    setTab("cards");
    void saveCards([card]);
  };
  const loading = !cards || !states;
  const backHref = notebookId ? `/notebook?id=${encodeURIComponent(notebookId)}` : "/";
  const phoneTab = handset && tab !== "cards" ? tab : null;
  return (
    <div className="flex h-dvh flex-col bg-[var(--chrome-bg)]">
      {!phoneTab && <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-3 py-3 sm:px-5">
        <Link to={backHref} className="icon-btn h-9 w-9 text-lg pointer-coarse:h-11 pointer-coarse:w-11" aria-label={notebookId ? "Back to the notebook" : "Library"} title={notebookId ? "Back to the notebook" : "Library"}>
          <Icon name="back" />
        </Link>
        <h1 className="mr-2 text-lg font-semibold tracking-tight text-slate-900">Cards</h1>
        <div role="tablist" aria-label="Cards view" className="segmented max-sm:order-last max-sm:w-full">
          {(["review", "cards", "approve"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => { setWritten(null); setTab(t); }} className="justify-center py-1.5 max-sm:flex-1 pointer-coarse:min-h-11">
              {t === "review" ? "Review" : t === "approve" ? "To approve" : "Browse"}
            </button>
          ))}
        </div>
        {scopeSelect}
        {!handset && <RemoteStatus />}
        <SyncBadge align="start" />
        <div className="ml-auto flex items-center gap-1">
          <Settings retention={retention} setRetention={setRetention} newPerDay={newPerDay} setNewPerDay={setNewPerDay} />
          <button className="icon-btn h-9 w-9 text-lg pointer-coarse:h-11 pointer-coarse:w-11" aria-pressed={chatOpen} onClick={() => setChatOpen(!chatOpen)} aria-label={chatOpen ? "Hide chat" : "Show chat"} title={chatOpen ? "Hide chat" : "Show chat"}>
            <Icon name="message" />
          </button>
        </div>
      </header>}
      <div className="flex min-h-0 flex-1">
        <main className={`min-w-0 flex-1 ${phoneTab ? "overflow-hidden" : "overflow-y-auto"}`}>
          {loading ? null : phoneTab ? (
            <PhoneCards
              tab={phoneTab}
              covered={chatOpen || !!citing}
              setTab={setTab}
              cards={cards}
              states={states}
              retention={retention}
              setRetention={setRetention}
              newPerDay={newPerDay}
              setNewPerDay={setNewPerDay}
              scope={scopeSelect}
              deckTitle={deckTitle}
              backHref={backHref}
              onRemote={() => setRemote(true)}
              onChat={() => setChatOpen(true)}
              onCurrent={setCurrent}
            />
          ) : tab === "review" ? (
            <Review initialCard={target} large={phone} cards={cards} states={states} retention={retention} newPerDay={newPerDay} onCurrent={setCurrent} onNew={firstCard} />
          ) : tab === "approve" ? <ApprovalQueue cards={cards} large={phone} initialCard={target}
            requests={params.get("queue") === "requests"} onCurrent={setCurrent} /> : (
            <Browse initialCard={written ?? target} write={!!written} cards={cards} states={states} notebookId={notebookId} onCurrent={setCurrent} />
          )}
        </main>
        {citing && (
          <aside className="flex w-[min(34rem,46vw)] shrink-0 border-l border-slate-200 max-[820px]:fixed max-[820px]:inset-0 max-[820px]:z-50 max-[820px]:w-full" data-citation-aside>
            <CitationViewer anchor={citing} onBack={() => setCiting(null)} backLabel="Back to the card" />
          </aside>
        )}
        {chatOpen && (
          <aside className="cards-chat flex w-[min(30rem,42vw)] shrink-0 border-l border-slate-200 max-[820px]:fixed max-[820px]:inset-y-0 max-[820px]:right-0 max-[820px]:z-50 max-[820px]:w-[min(30rem,100vw)] max-[820px]:shadow-lift">
            <div className="flex min-h-0 w-full flex-col">
              {/* Over the card on a phone: a way back to it. */}
              <div className="hidden shrink-0 items-center justify-between border-b border-slate-200 bg-white px-3 pb-1 pt-[max(0.25rem,env(safe-area-inset-top))] max-[820px]:flex">
                <span className="text-sm font-semibold text-slate-800">Chat</span>
                <button className="btn btn-ghost btn-sm" onClick={() => setChatOpen(false)}>Done</button>
              </div>
              <div className="flex min-h-0 flex-1">
              <ChatPanel
                mode="drawing"
                initialThread={params.get("thread") ?? undefined}
                visible={chatOpen}
                notebookId={`cards:${notebookId}`}
                notebookTitle={deckTitle}
                sections={[]}
                current={null}
                selection={null}
                sectionEl={() => undefined}
                ipad={null}
                source={{ chip, prepare, intro: chatIntro }}
              />
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

function Settings(p: { retention: number; setRetention(v: number): void; newPerDay: number; setNewPerDay(v: number): void }) {
  return (
    <details className="relative">
      <summary className="icon-btn h-9 w-9 list-none text-lg pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Review settings" title="Review settings">
        <Icon name="settings" />
      </summary>
      <div className="absolute right-0 top-full z-40 mt-1 w-72 space-y-3 rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-lift">
        <ReviewSettingsFields {...p} />
      </div>
    </details>
  );
}

// ── Review ───────────────────────────────────────────────────────────────────────────────────

function Review(p: { initialCard: string | null; large: boolean; cards: CardEntity[]; states: Map<string, CardStateEntity>; retention: number; newPerDay: number; onCurrent(c: CardEntity | null): void; onNew(): void }) {
  const { now, counts, item, rate, undo, nextDue } = useReview(p.cards, p.states, p.retention, p.newPerDay, p.initialCard);
  const { onCurrent } = p;
  useEffect(() => onCurrent(item?.card ?? null), [item?.card, onCurrent]);

  const undoLast = useCallback(async () => { await undo?.(); }, [undo]);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (modalOpen() || typing(e) || e.altKey || e.repeat || !undo || e.key.toLowerCase() !== "z" || e.shiftKey) return;
      e.preventDefault();
      void undoLast();
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [undo, undoLast]);

  const title = `${counts.due} due · ${counts.fresh} new`;
  useCardDisplay(
    !item && p.cards.length > 0 ? { stage: "done", title: "All caught up", snippet: "Nothing to review right now.", labels: undo ? { undo: "Undo" } : {} } : null,
    "",
    (action) => { if (action === "undo") void undoLast(); },
  );

  const tally = (
    <div className="flex items-center justify-center gap-4 text-sm tabular-nums" aria-label="Today">
      <span className="text-sky-700" title="New cards left today">{counts.fresh} new</span>
      <span className="text-emerald-700" title="Due now">{counts.due} due</span>
      {undo && (
        <button className="btn btn-ghost btn-sm" onClick={() => void undoLast()} title="Undo the last answer (Z)">
          <Icon name="undo" /> Undo
        </button>
      )}
    </div>
  );

  if (!p.cards.length)
    return (
      <Empty title="No cards yet">
        <p>Ask the chat to make cards from a notebook.</p>
        <button className="btn btn-primary mt-5 pointer-coarse:min-h-11" onClick={p.onNew}><Icon name="plus" />New card</button>
      </Empty>
    );
  if (!item)
    return (
      <div className="pt-10">
        {tally}
        <Empty title="All caught up">
          {Number.isFinite(nextDue) ? <>The next card is due in {formatInterval(nextDue - now)}.</> : "Nothing is scheduled."}
          {counts.unseen > 0 && <> {counts.unseen} new card{counts.unseen === 1 ? "" : "s"} wait{counts.unseen === 1 ? "s" : ""} for tomorrow&apos;s allowance.</>}
        </Empty>
      </div>
    );
  return (
    <div className={`mx-auto flex flex-col gap-4 px-4 py-6 ${p.large ? "max-w-6xl" : "max-w-3xl"}`}>
      {tally}
      <Asking large={p.large} title={title} undo={undo ? undoLast : null} key={stateId(item.card.id, item.n)} item={item} retention={p.retention} rate={rate} />
    </div>
  );
}

/** One card being asked: the front, then the answer and the four buttons with their intervals. */
function Asking({ large, title, undo, item, retention, rate }: { large: boolean; title: string; undo: (() => Promise<void>) | null; item: QueueItem; retention: number; rate(item: QueueItem, rating: Rating, tookMs: number): Promise<void> }) {
  const [revealed, setRevealed] = useState(false);
  const [shownAt] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ at: number; next: Record<Rating, CardStateData> } | null>(null);
  useEffect(() => {
    let live = true;
    const at = Date.now();
    void previewAnswers(item.state, at, retention).then((next) => live && setPreview({ at, next }));
    return () => void (live = false);
  }, [item.state, retention]);
  const picking = useRef(false);
  const pick = useCallback(async (rating: Rating) => {
    if (picking.current) return;
    picking.current = true;
    setBusy(true);
    try {
      await rate(item, rating, Date.now() - shownAt);
    } finally {
      picking.current = false;
      setBusy(false);
    }
  }, [rate, item, shownAt]);
  // On the phone: tap to show the answer, then swipe left for Again or right for Good, with when each
  // brings the card back.
  const hint = (r: Rating) => (preview ? formatInterval(preview.next[r].due - preview.at) : undefined);
  const undoLabel = undo ? { undo: "Undo" } : {};
  useCardDisplay(
    busy ? null : {
      stage: revealed ? "answer" : "question",
      title,
      snippet: promptSnippet(item.card.data, item.card.data.type === "cloze" ? item.n : null),
      labels: revealed ? { left: "Again", right: "Good", ...undoLabel } : { tap: "Show answer", ...undoLabel },
      hints: revealed ? { left: hint(1), right: hint(3) } : undefined,
    },
    stateId(item.card.id, item.n),
    (action) => {
      if (action === "tap") setRevealed(true);
      else if (action === "undo") void undo?.();
      else void pick(action === "left" ? 1 : 3);
    },
  );
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (modalOpen() || typing(e) || e.altKey || e.repeat || e.metaKey || e.ctrlKey) return;
      if (!revealed && (e.key === " " || e.key === "Enter")) {
        e.preventDefault();
        setRevealed(true);
      } else if (revealed && (/^[1-4]$/.test(e.key) || e.key === " ")) {
        e.preventDefault();
        void pick(e.key === " " ? 3 : (Number(e.key) as Rating));
      }
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [revealed, pick]);
  return (
    <>
      <article className={`rounded-2xl border border-slate-200 bg-white p-6 shadow-card ${large ? "card-stage card-enter min-h-[60dvh] sm:p-12" : "min-h-[18rem] sm:p-8"}`} aria-live="polite" data-testid="review-card">
        <CardFace card={item.card.data} n={item.n} revealed={revealed} />
      </article>
      <div className="flex items-center justify-center gap-2">
        {!revealed ? (
          <button className="btn btn-primary min-w-48 justify-center" onClick={() => setRevealed(true)}>
            Show answer <kbd className="ml-1 text-xs opacity-70">Space</kbd>
          </button>
        ) : (
          RATINGS.map((r) => (
            <button key={r.rating} disabled={busy} onClick={() => void pick(r.rating)} className={`btn min-w-0 flex-1 flex-col items-center justify-center gap-0 py-1.5 sm:max-w-28 ${r.rating === 1 ? "btn-secondary text-rose-700" : r.rating === 3 ? "btn-primary" : "btn-secondary"}`} title={`${r.label} (${r.key})`}>
              <span className="text-sm font-medium">{r.label}</span>
              <span className="text-xs tabular-nums opacity-75">{preview ? formatInterval(preview.next[r.rating].due - preview.at) : "…"}</span>
            </button>
          ))
        )}
      </div>
      <p className="text-center text-xs text-slate-400">
        {large ? (revealed ? "On the phone: swipe ← Again or Good →" : "On the phone: tap to show the answer")
          : revealed ? "1 Again · 2 Hard · 3 or Space Good · 4 Easy · Z undo" : "Recall the answer first, then show it."}
      </p>
    </>
  );
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-md px-6 py-[clamp(3rem,18vh,12rem)] text-center">
      <span className="mx-auto mb-4 grid size-14 place-items-center rounded-2xl bg-brand-50 text-2xl text-brand-700"><Icon name="cards" /></span>
      <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
      <div className="mt-1 text-sm text-slate-500">{children}</div>
    </div>
  );
}

// ── Browse and edit ──────────────────────────────────────────────────────────────────────────

function stateLabel(card: CardEntity, states: Map<string, CardStateEntity>, now: number) {
  if (card.data.suspended) return "suspended";
  const ns = card.data.type === "cloze" ? clozeNumbers(card.data.front) : [0];
  const seen = (ns.length ? ns : [0]).map((n) => states.get(stateId(card.id, n))?.data).filter((s) => s?.reps);
  if (!seen.length) return "new";
  const due = Math.min(...seen.map((s) => s!.due));
  return due <= now ? "due" : `in ${formatInterval(due - now)}`;
}

/** Which cards Browse lists: all, those due now, those scheduled later, or never reviewed (FT-042). */
type DueFilter = "all" | "due" | "later" | "new";
const dueGroup = (label: string): Exclude<DueFilter, "all"> | null => (label === "due" ? "due" : label === "new" ? "new" : label.startsWith("in ") ? "later" : null);

function Browse(p: { initialCard: string | null; write: boolean; cards: CardEntity[]; states: Map<string, CardStateEntity>; notebookId: string; onCurrent(c: CardEntity | null): void }) {
  const [selectedId, setSelectedId] = useState(p.initialCard);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DueFilter>("all");
  const [now] = useState(() => Date.now());
  const groups = useMemo(() => new Map(p.cards.map((c) => [c.id, dueGroup(stateLabel(c, p.states, now))])), [p.cards, p.states, now]);
  const counts = useMemo(() => {
    const n = { due: 0, later: 0, new: 0 };
    for (const g of groups.values()) if (g) n[g]++;
    return n;
  }, [groups]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const inGroup = filter === "all" ? p.cards : p.cards.filter((c) => groups.get(c.id) === filter);
    return q ? inGroup.filter((c) => `${c.data.front}\n${c.data.back}\n${c.data.tags?.join(" ") ?? ""}`.toLowerCase().includes(q)) : inGroup;
  }, [p.cards, query, filter, groups]);
  // A card just made isn't in the list until the live query catches up: show nothing meanwhile,
  // not the first card, or typing would go into the wrong one.
  const selected = selectedId ? (p.cards.find((c) => c.id === selectedId) ?? null) : (shown[0] ?? null);
  const focusFront = useRef<string | null>(p.write ? p.initialCard : null);
  useEffect(() => {
    if (!focusFront.current || selected?.id !== focusFront.current) return;
    document.querySelector<HTMLTextAreaElement>("[data-card-front]")?.focus();
    focusFront.current = null;
  }, [selected]);
  const remove = async (card: CardEntity) => {
    const i = shown.findIndex((c) => c.id === card.id);
    setSelectedId((shown[i + 1] ?? shown[i - 1])?.id ?? null);
    const row = await cardRow(card.id);
    if (row) await putCardRows([{ ...row, deleted: 1 as const }]);
  };
  const { onCurrent } = p;
  useEffect(() => onCurrent(selected), [selected, onCurrent]);

  const add = useCallback(async () => {
    const target = p.notebookId || selected?.notebookId || "";
    const card = newCard(target, selected?.notebookId === target ? (selected?.parentId ?? "") : "", { type: "basic" });
    // Selected first, so the old card's editor is gone before the new one is saved.
    setSelectedId(card.id);
    focusFront.current = card.id;
    setQuery("");
    await saveCards([card]);
  }, [p.notebookId, selected]);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (modalOpen() || typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "n") {
        e.preventDefault();
        void add();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const i = shown.findIndex((c) => c.id === selected?.id);
        const next = shown[Math.max(0, Math.min(shown.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
        if (next) {
          e.preventDefault();
          setSelectedId(next.id);
        }
      }
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [add, shown, selected]);

  return (
    <div className="flex h-full min-h-0 max-[640px]:flex-col">
      <div className="flex w-72 shrink-0 flex-col border-r border-slate-200 bg-white max-[640px]:max-h-64 max-[640px]:w-full max-[640px]:border-b max-[640px]:border-r-0">
        <div className="flex items-center gap-1 p-2">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search cards" aria-label="Search cards" className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 px-2 text-sm pointer-coarse:h-11" />
          <button className="btn btn-primary btn-sm pointer-coarse:min-h-11" onClick={() => void add()} title="New card (N)">
            <Icon name="plus" /> New
          </button>
        </div>
        <div role="radiogroup" aria-label="Show cards" className="flex gap-1 px-2 pb-2 text-xs" data-due-filter>
          {([["all", `All ${p.cards.length}`], ["due", `Due ${counts.due}`], ["later", `Coming up ${counts.later}`], ["new", `New ${counts.new}`]] as const).map(([f, label]) => (
            <button key={f} type="button" role="radio" aria-checked={filter === f} onClick={() => setFilter(f)}
              className={`rounded-full px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${filter === f ? "bg-brand-600 text-on-accent" : "bg-slate-100 text-slate-600"}`}>{label}</button>
          ))}
        </div>
        <CardList shown={shown} selectedId={selected?.id ?? null} onSelect={setSelectedId} states={p.states} now={now}
          empty={query ? "No cards match." : "No cards yet. Press N for a new one."} />
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {selected ? <Editor key={selected.id} card={selected} onDelete={() => void remove(selected)} /> : <Empty title="No card selected">Pick a card on the left, or make a new one.</Empty>}
      </div>
    </div>
  );
}

/** A row's height in the card list: two lines of the question and one of its state, fixed so the
 *  list can be windowed (a touch screen's rows are taller). */
export const CARD_ROW_PX = 64;
export const CARD_ROW_COARSE_PX = 76;
const OVERSCAN = 8;

/**
 * The browse list, windowed: only the rows in view (and a few either side) are in the DOM, however
 * large the deck, each saying where it is in the whole (aria-setsize, aria-posinset). The selected
 * card is scrolled into view when it changes (arrow keys, a new card).
 */
export function CardList(p: { shown: CardEntity[]; selectedId: string | null; onSelect(id: string): void; states: Map<string, CardStateEntity>; now: number; empty: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [row] = useState(() => (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches ? CARD_ROW_COARSE_PX : CARD_ROW_PX));
  const [view, setView] = useState({ top: 0, height: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setView({ top: el.scrollTop, height: el.clientHeight });
    measure();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);
  const index = p.shown.findIndex((c) => c.id === p.selectedId);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || index < 0) return;
    const top = index * row;
    const height = el.clientHeight || view.height;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (height && top + row > el.scrollTop + height) el.scrollTop = top + row - height;
    else return;
    setView((v) => ({ ...v, top: el.scrollTop }));
  }, [index, row, view.height]);
  const total = p.shown.length * row;
  // No layout yet (or a test): a screenful.
  const height = view.height || 600;
  // A list that got shorter (a search) can't be scrolled past its end.
  const top = Math.min(view.top, Math.max(0, total - height));
  const start = Math.max(0, Math.floor(top / row) - OVERSCAN);
  const end = Math.min(p.shown.length, Math.ceil((top + height) / row) + OVERSCAN);
  return (
    <div ref={box} role="listbox" aria-label="Cards" className="min-h-0 flex-1 overflow-y-auto px-1 pb-2" onScroll={(e) => {
      // Read now: the event's target is gone by the time the update runs.
      const top = e.currentTarget.scrollTop;
      setView((v) => ({ ...v, top }));
    }}>
      <div className="relative" style={{ height: total }}>
        {p.shown.slice(start, end).map((c, k) => {
          const i = start + k;
          return (
            <div key={c.id} role="option" aria-selected={c.id === p.selectedId} aria-setsize={p.shown.length} aria-posinset={i + 1} className="absolute inset-x-0" style={{ top: i * row, height: row }}>
              <button onClick={() => p.onSelect(c.id)} className={`flex h-full w-full flex-col overflow-hidden rounded-lg px-2 py-1.5 text-left text-sm pointer-coarse:py-2.5 ${c.id === p.selectedId ? "bg-brand-50 text-brand-800" : "text-slate-700 hover:bg-slate-50"}`}>
                <span className="line-clamp-2">{cardSnippet(c.data.front)}</span>
                <span className="text-xs text-slate-400">{c.data.type} · {stateLabel(c, p.states, p.now)}</span>
              </button>
            </div>
          );
        })}
      </div>
      {!p.shown.length && <p className="px-2 py-4 text-center text-sm text-slate-400">{p.empty}</p>}
    </div>
  );
}

function Editor({ card, onDelete }: { card: CardEntity; onDelete(): void }) {
  // Edits save as you type (shortly after you stop) and when you leave a field.
  const [draft, setDraft] = useState<CardData>(card.data);
  const [pending, setPending] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(draft);
  useEffect(() => {
    latest.current = draft;
  });
  const save = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const row = (await cardRow(card.id)) as CardEntity | undefined;
    if (row && !row.deleted && JSON.stringify(row.data) !== JSON.stringify(latest.current)) await putCardRows([{ ...row, data: latest.current }]);
    // Typing during the write started another save; until it runs, the box keeps what you typed.
    if (!timer.current) setPending(false);
  }, [card.id]);
  useEffect(() => () => void save(), [save]);
  // A change from elsewhere (the chat's reviewed changes, another device) shows unless you're mid-edit.
  const [seen, setSeen] = useState(card.data);
  if (seen !== card.data) {
    setSeen(card.data);
    if (!pending) setDraft(card.data);
  }
  const change = (patch: Partial<CardData>) => {
    const next = { ...draft, ...patch };
    if (patch.front !== undefined && clozeNumbers(next.front).length && next.type === "basic" && !next.back.trim()) next.type = "cloze";
    latest.current = next;
    setDraft(next);
    setPending(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), 600);
  };
  const [side, setSide] = useState<"front" | "back">("front");
  const cloze = draft.type === "cloze";
  const ns = clozeNumbers(draft.front);
  return (
    <div className="mx-auto grid max-w-4xl gap-4 px-4 py-5 xl:grid-cols-2">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div role="radiogroup" aria-label="Card type" className="flex rounded-lg bg-slate-100 p-0.5 text-sm">
            {(["basic", "cloze"] as const).map((t) => (
              <button key={t} role="radio" aria-checked={draft.type === t} onClick={() => change({ type: t })} className={`rounded-md px-3 py-0.5 ${draft.type === t ? "bg-white font-medium text-slate-900 shadow-card" : "text-slate-500"}`}>
                {t === "basic" ? "Basic" : "Cloze"}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-1 text-sm text-slate-600" title="A suspended card never comes up in review">
            <input type="checkbox" checked={!!draft.suspended} onChange={(e) => change({ suspended: e.target.checked || undefined })} /> Suspended
          </label>
          <button className="btn btn-ghost btn-sm ml-auto text-rose-700" onClick={onDelete}>
            <Icon name="trash" /> Delete
          </button>
        </div>
        <Field label={cloze ? "Text" : "Front"} hint={cloze ? "Hide parts with {{c1::answer}} or {{c1::answer::hint}}. Each number is asked on its own." : "The question. Markdown, $maths$, inline SVG."}>
          <textarea data-card-front aria-label={cloze ? "Text" : "Front"} value={draft.front} onChange={(e) => change({ front: e.target.value })} onBlur={() => void save()} rows={6} className="w-full rounded-lg border border-slate-200 p-2 font-mono text-sm" />
        </Field>
        <Field label={cloze ? "Extra" : "Back"} hint={cloze ? "Optional, shown with the answer." : "The answer."}>
          <textarea aria-label={cloze ? "Extra" : "Back"} value={draft.back} onChange={(e) => change({ back: e.target.value })} onBlur={() => void save()} rows={5} className="w-full rounded-lg border border-slate-200 p-2 font-mono text-sm" />
        </Field>
        <Field label="Source quote" hint="The passage the card is based on, quoted exactly.">
          <textarea aria-label="Source quote" value={draft.source?.quote ?? ""} onChange={(e) => change({ source: e.target.value ? { ...draft.source, quote: e.target.value } : undefined })} onBlur={() => void save()} rows={2} className="w-full rounded-lg border border-slate-200 p-2 text-sm" />
          <input aria-label="Source" value={draft.source?.cite ?? ""} disabled={!draft.source?.quote} onChange={(e) => change({ source: { quote: draft.source?.quote ?? "", ...(e.target.value ? { cite: e.target.value } : {}) } })} onBlur={() => void save()} placeholder="Where it's from (e.g. Rosen §9.5, p. 608)" className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm" />
        </Field>
      </div>
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium text-slate-700">Preview</span>
          <button className={`rounded-md px-2 py-0.5 ${side === "front" ? "bg-slate-200 text-slate-900" : "text-slate-500"}`} onClick={() => setSide("front")}>Asked</button>
          <button className={`rounded-md px-2 py-0.5 ${side === "back" ? "bg-slate-200 text-slate-900" : "text-slate-500"}`} onClick={() => setSide("back")}>Answer</button>
          {cloze && <span className="ml-auto text-xs text-slate-400">{ns.length ? `${ns.length} cloze${ns.length === 1 ? "" : "s"}, showing c${ns[0]}` : "No {{c1::…}} yet"}</span>}
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-card">
          {draft.front.trim() ? <CardFace card={draft} n={ns[0] ?? 0} revealed={side === "back"} /> : <CardText text="_Write the front to see it here._" className="text-slate-400" />}
        </div>
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <div>
      <span className="mb-1 block text-sm font-medium text-slate-800">{label}</span>
      {children}
      <span className="mt-0.5 block text-xs text-slate-500">{hint}</span>
    </div>
  );
}
