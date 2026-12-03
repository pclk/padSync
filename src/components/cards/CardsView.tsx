"use client";

import { courseOf, courseStudy, studyForCards } from "@/lib/study";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  answer,
  buildQueue,
  cardBundle,
  cardNotebooks,
  cardRow,
  cardsAppStore,
  cardStates,
  clozeNumbers,
  formatInterval,
  liveCards,
  logCardEvent,
  newCard,
  previewAnswers,
  putCardRows,
  RATINGS,
  restoreState,
  saveCards,
  setCardTarget,
  stateId,
  type QueueItem,
  type Rating,
} from "@/lib/cards";
import { useStoredState } from "@/lib/hooks";
import { useStoreQuery } from "@/lib/store-query";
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
import { cardsChatIntro, cardSnippet } from "./format";

// Mini ACS (docs/cards.md): review due cards, or browse and edit them, with the chat beside you.
// The chat sees the card on screen and every card in view, and its changes come back as
// out/cards.json to review (CardChanges). /cards shows every notebook's cards; ?notebook=<id> one.

type Tab = "review" | "cards" | "approve";
/** Notebook text sent with the cards is cut here: enough for a week's Reference. */
const NOTES_CHARS = 200_000;

const typing = (e: KeyboardEvent) => e.target instanceof HTMLElement && e.target.matches("input, textarea, select, [contenteditable=true]");
/** A dialog (the chat's proposal review) has the keys. */
const modalOpen = () => !!document.querySelector('[aria-modal="true"]');

export default function CardsView() {
  const params = useSearchParams();
  const router = useRouter();
  const notebookId = params.get("notebook") ?? "";
  const [tab, setTab] = useState<Tab>(() => (params.get("tab") === "approve" ? "approve" : params.get("tab") === "cards" ? "cards" : "review"));
  const [retention, setRetention] = useCardRetention();
  const [newPerDay, setNewPerDay] = useCardsPerDay();
  // Review opens with the chat closed so the card has the room; the chat button toggles it on demand.
  const [chatOpen, setChatOpen] = useState(false);
  const [current, setCurrent] = useState<CardEntity | null>(null);
  const chatIntro = useMemo(() => cardsChatIntro(!!notebookId), [notebookId]);

  const notebooks = useStoreQuery(cardNotebooks, [], cardsAppStore);
  const cards = useStoreQuery(() => liveCards(notebookId || undefined), [notebookId], cardsAppStore);
  const states = useStoreQuery(() => cardStates(notebookId || undefined), [notebookId], cardsAppStore);
  const notebook = notebooks?.find((n) => n.id === notebookId);
  const deckTitle = notebookId ? (notebook?.data.title ?? "Notebook") : "All cards";
  const withCards = useStoreQuery(async () => new Set((await liveCards()).map((c) => c.notebookId)), [], cardsAppStore);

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
      className="h-9 max-w-[16rem] truncate rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
      value={notebookId}
      onChange={(e) => router.replace(e.target.value ? `/cards?notebook=${encodeURIComponent(e.target.value)}` : "/cards")}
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

  // On a phone, the remote for a Mac showing Cards (CardRemote); it opens again next time if it was
  // left open. The Mac (or iPad) needs nothing turned on: it shows cards large while a phone is here.
  const handset = /iPhone|iPod|Android.*Mobile/i.test(navigator.userAgent) || window.matchMedia("(pointer: coarse) and (max-width: 600px)").matches;
  const [remote, setRemote] = useStoredState("padsync.cards.remote", false);
  const phone = usePhoneRemote();
  if (remote && handset && !isGuest()) return <CardRemote close={() => setRemote(false)} />;
  const loading = !cards || !states;
  return (
    <div className="flex h-dvh flex-col bg-slate-50">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <Link href={notebookId ? `/notebook?id=${encodeURIComponent(notebookId)}` : "/"} className="icon-btn h-9 w-9 text-lg pointer-coarse:h-11 pointer-coarse:w-11" aria-label={notebookId ? "Back to the notebook" : "Library"} title={notebookId ? "Back to the notebook" : "Library"}>
          <Icon name="back" />
        </Link>
        <h1 className="mr-1 text-base font-semibold text-slate-900">Cards</h1>
        {scopeSelect}
        <div role="tablist" aria-label="Cards view" className="flex rounded-lg bg-slate-100 p-0.5">
          {(["review", "cards", "approve"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`rounded-md px-3 py-1 text-sm font-medium pointer-coarse:min-h-11 ${tab === t ? "bg-white text-slate-900 shadow-card" : "text-slate-500 hover:text-slate-800"}`}>
              {t === "review" ? "Review" : t === "approve" ? "Approve" : "Browse"}
            </button>
          ))}
        </div>
        {!isGuest() && handset && (
          <button className="btn btn-primary btn-sm pointer-coarse:min-h-11" onClick={() => setRemote(true)} title="Swipe here while the Mac shows the cards">Phone remote</button>
        )}
        {!handset && <RemoteStatus />}
        <SyncBadge align="start" />
        <div className="ml-auto flex items-center gap-1">
          <Settings retention={retention} setRetention={setRetention} newPerDay={newPerDay} setNewPerDay={setNewPerDay} />
          <button className="icon-btn h-9 w-9 text-lg pointer-coarse:h-11 pointer-coarse:w-11" aria-pressed={chatOpen} onClick={() => setChatOpen(!chatOpen)} aria-label={chatOpen ? "Hide chat" : "Show chat"} title={chatOpen ? "Hide chat" : "Show chat"}>
            <Icon name="message" />
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <main className="min-w-0 flex-1 overflow-y-auto">
          {loading ? null : tab === "review" ? (
            <Review large={phone} cards={cards} states={states} retention={retention} newPerDay={newPerDay} onCurrent={setCurrent} onBrowse={() => setTab("cards")} />
          ) : tab === "approve" ? <ApprovalQueue cards={cards} large={phone} /> : (
            <Browse cards={cards} states={states} notebookId={notebookId} onCurrent={setCurrent} />
          )}
        </main>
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
        <label className="block">
          <span className="flex justify-between font-medium text-slate-800">Target recall <span className="tabular-nums text-slate-500">{Math.round(p.retention * 100)}%</span></span>
          <input type="range" min={0.8} max={0.97} step={0.01} value={p.retention} onChange={(e) => p.setRetention(Number(e.target.value))} className="w-full" />
          <span className="text-xs text-slate-500">How likely you should still remember a card when it comes back. Higher means more reviews.</span>
        </label>
        <label className="block">
          <span className="font-medium text-slate-800">New cards a day</span>
          <input type="number" min={0} max={500} value={p.newPerDay} onChange={(e) => p.setNewPerDay(Math.max(0, Math.min(500, Math.round(Number(e.target.value) || 0))))} className="ml-2 w-20 rounded-md border border-slate-200 px-2 py-0.5 tabular-nums" />
        </label>
      </div>
    </details>
  );
}

// ── Review ───────────────────────────────────────────────────────────────────────────────────

function Review(p: { large: boolean; cards: CardEntity[]; states: Map<string, CardStateEntity>; retention: number; newPerDay: number; onCurrent(c: CardEntity | null): void; onBrowse(): void }) {
  // The clock moves on its own so cards in a learning step (minutes away) come back while you sit here.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const { queue, counts } = useMemo(() => buildQueue(p.cards, p.states, now, p.newPerDay), [p.cards, p.states, now, p.newPerDay]);
  const [undo, setUndo] = useState<{ id: string; previous: CardStateEntity | undefined } | null>(null);
  const item: QueueItem | undefined = queue[0];
  const { onCurrent } = p;
  useEffect(() => onCurrent(item?.card ?? null), [item?.card, onCurrent]);

  const rate = useCallback(async (it: QueueItem, rating: Rating, tookMs: number) => {
    const id = stateId(it.card.id, it.n);
    const previous = (await cardRow(id)) as CardStateEntity | undefined;
    await answer(it, rating, { retention: p.retention, tookMs });
    setUndo({ id, previous });
    setNow(Date.now());
  }, [p.retention]);

  const undoLast = useCallback(async () => {
    if (!undo) return;
    await restoreState(undo.previous, undo.id);
    await logCardEvent((await cardRow(undo.id))?.notebookId ?? "", null, "card_review_undo", { state: undo.id });
    setUndo(null);
    setNow(Date.now());
  }, [undo]);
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

  const nextDue = useMemo(() => {
    const live = new Set(p.cards.filter((c) => !c.data.suspended).map((c) => c.id));
    let min = Infinity;
    for (const s of p.states.values()) if (s.data.reps && s.data.due > now && live.has(s.parentId)) min = Math.min(min, s.data.due);
    return min;
  }, [p.states, p.cards, now]);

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
        Make cards at the end of a week&apos;s review: ask the chat to <em>propose cards from this notebook</em>, or write your own under{" "}
        <button className="font-medium text-brand-700 underline-offset-2 hover:underline" onClick={p.onBrowse}>Browse</button>.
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
  // On the phone: tap to show the answer, then swipe left for Hard or right for Good (Again and Easy
  // are buttons there), with when each brings the card back.
  const hint = (r: Rating) => (preview ? formatInterval(preview.next[r].due - preview.at) : undefined);
  const undoLabel = undo ? { undo: "Undo" } : {};
  useCardDisplay(
    busy ? null : {
      stage: revealed ? "answer" : "question",
      title,
      snippet: promptSnippet(item.card.data, item.card.data.type === "cloze" ? item.n : null),
      labels: revealed ? { again: "Again", left: "Hard", right: "Good", easy: "Easy", ...undoLabel } : { tap: "Show answer", ...undoLabel },
      hints: revealed ? { again: hint(1), left: hint(2), right: hint(3), easy: hint(4) } : undefined,
    },
    stateId(item.card.id, item.n),
    (action) => {
      if (action === "tap") setRevealed(true);
      else if (action === "undo") void undo?.();
      else void pick(({ again: 1, left: 2, right: 3, easy: 4 } as const)[action]);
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
        {large ? (revealed ? "On the phone: swipe ← Hard or Good →, or tap Again or Easy" : "On the phone: tap to show the answer")
          : revealed ? "1 Again · 2 Hard · 3 or Space Good · 4 Easy · Z undo" : "Recall the answer first, then show it."}
      </p>
    </>
  );
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-md px-6 py-16 text-center">
      <Icon name="cards" className="mx-auto mb-3 text-3xl text-slate-300" />
      <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
      <p className="mt-1 text-sm text-slate-500">{children}</p>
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

function Browse(p: { cards: CardEntity[]; states: Map<string, CardStateEntity>; notebookId: string; onCurrent(c: CardEntity | null): void }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [now] = useState(() => Date.now());
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? p.cards.filter((c) => `${c.data.front}\n${c.data.back}\n${c.data.tags?.join(" ") ?? ""}`.toLowerCase().includes(q)) : p.cards;
  }, [p.cards, query]);
  // A card just made isn't in the list until the live query catches up: show nothing meanwhile,
  // not the first card, or typing would go into the wrong one.
  const selected = selectedId ? (p.cards.find((c) => c.id === selectedId) ?? null) : (shown[0] ?? null);
  const focusFront = useRef<string | null>(null);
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
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search cards" aria-label="Search cards" className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 px-2 text-sm" />
          <button className="btn btn-primary btn-sm" onClick={() => void add()} title="New card (N)">
            <Icon name="plus" /> New
          </button>
        </div>
        <ul role="listbox" aria-label="Cards" className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
          {shown.map((c) => (
            <li key={c.id} role="option" aria-selected={c.id === selected?.id}>
              <button onClick={() => setSelectedId(c.id)} className={`w-full rounded-lg px-2 py-1.5 text-left text-sm pointer-coarse:min-h-11 pointer-coarse:py-2.5 ${c.id === selected?.id ? "bg-brand-50 text-brand-800" : "text-slate-700 hover:bg-slate-50"}`}>
                <span className="line-clamp-2">{cardSnippet(c.data.front)}</span>
                <span className="text-xs text-slate-400">{c.data.type} · {stateLabel(c, p.states, now)}</span>
              </button>
            </li>
          ))}
          {!shown.length && <li className="px-2 py-4 text-center text-sm text-slate-400">{query ? "No cards match." : "No cards yet. Press N for a new one."}</li>}
        </ul>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {selected ? <Editor key={selected.id} card={selected} onDelete={() => void remove(selected)} /> : <Empty title="No card selected">Pick a card on the left, or make a new one.</Empty>}
      </div>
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
