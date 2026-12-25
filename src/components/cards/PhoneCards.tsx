import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link } from "react-router";
import { formatInterval, previewAnswers, RATINGS, saveCards, stateId, type QueueItem, type Rating } from "@/lib/cards";
import { startConceptCards } from "@/lib/concept-cards";
import { useStoredState } from "@/lib/hooks";
import type { CardData, CardEntity, CardStateData, CardStateEntity } from "@/lib/types";
import { Icon } from "../Icons";
import { decideCard, inView, QUICK } from "./ApprovalQueue";
import { CardFace, CardText, ClozeText } from "./CardFace";
import { useScreenNearby } from "./CardRemote";
import { COLOR } from "./remote";
import { ReviewSettingsFields } from "./ReviewSettings";
import { burst, FlyOff, SwipeCard, SwipeGlow, type Side } from "./Swipe";
import { useHeldCard, useReview } from "./useReview";

// Cards on a phone with no Mac beside you (docs/developer/11-studying.md, "On the iPhone"): on the train or over a
// meal, one-handed. The card fills the screen and everything is a gesture, the same as on the phone
// remote: tap to show the answer, swipe left for Again or right for Good. Everything else
// (notebook, Approve, Browse, session length, settings, chat) is in one menu. A session can be cut
// short at any moment and picks up where it was; a Mac or iPad showing Cards is offered as the
// screen. Answers are saved on the phone first, so review works offline and syncs later.

export type PhoneTab = "review" | "approve";

export interface PhoneCardsProps {
  tab: PhoneTab;
  covered: boolean;
  setTab(tab: PhoneTab | "cards"): void;
  cards: CardEntity[];
  states: Map<string, CardStateEntity>;
  retention: number;
  setRetention(v: number): void;
  newPerDay: number;
  setNewPerDay(v: number): void;
  /** The notebook picker. */
  scope: ReactNode;
  deckTitle: string;
  backHref: string;
  onRemote(): void;
  onChat(): void;
  onCurrent(card: CardEntity | null): void;
}

const subscribeOnline = (cb: () => void) => {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => { window.removeEventListener("online", cb); window.removeEventListener("offline", cb); };
};
const useOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);

export function PhoneCards(p: PhoneCardsProps) {
  const [menu, setMenu] = useState(false);
  const [goal, setGoal] = useStoredState<Goal>("padsync.cards.sessionGoal", "none");
  const nearby = useScreenNearby();
  const online = useOnline();
  const waiting = useMemo(() => p.cards.filter((c) => inView(c, "pending")).length, [p.cards]);
  // The undo button lives in the top bar; each screen hands up what it would take back.
  const [undo, setUndo] = useState<{ run(): void } | null>(null);
  return (
    <div className="relative flex h-full select-none flex-col overflow-hidden bg-slate-50 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-[max(0.5rem,env(safe-area-inset-top))]" data-swipe-root data-phone-cards>
      <SwipeGlow />
      <header className="flex items-center gap-1">
        <Link to={p.backHref} className="icon-btn h-11 w-11 shrink-0 text-lg" aria-label="Back" title="Back"><Icon name="back" /></Link>
        <button className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center rounded-lg px-1 text-left" onClick={() => setMenu(true)}>
          <span className="w-full truncate text-base font-semibold text-slate-900">{p.tab === "approve" ? "Approve" : "Review"}</span>
          <span className="w-full truncate text-xs text-slate-500">{p.deckTitle}</span>
        </button>
        {undo && <button className="btn btn-secondary btn-sm min-h-10 shrink-0" onClick={undo.run}><Icon name="undo" /> Undo</button>}
        <button className="icon-btn h-11 w-11 shrink-0 text-lg" aria-label="Menu" title="Menu" aria-expanded={menu} onClick={() => setMenu(true)}><Icon name="more" /></button>
      </header>
      {!online && (
        <p role="status" className="mt-1 rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-600">Offline. Answers are saved on this phone and sync when you&rsquo;re back online.</p>
      )}
      {nearby && (
        <div className="mt-1 flex items-center gap-2 rounded-lg bg-emerald-50 py-1 pl-3 pr-1 text-sm text-emerald-800">
          <span className="min-w-0 flex-1">Cards is open on your Mac or iPad.</span>
          <button className="btn btn-sm min-h-10 shrink-0 bg-emerald-600 text-on-accent" onClick={p.onRemote}>Use as remote</button>
        </div>
      )}
      {p.tab === "review" ? (
        <PhoneReview {...p} covered={p.covered || menu} goal={goal} setUndo={setUndo} waiting={waiting} />
      ) : (
        <PhoneApprove cards={p.cards} setUndo={setUndo} onReview={() => p.setTab("review")} />
      )}
      {menu && (
        <Sheet title="Cards" close={() => setMenu(false)}>
          <div className="space-y-4 text-sm">
            <div className="[&_select]:h-11 [&_select]:w-full [&_select]:max-w-none">{p.scope}</div>
            <div role="tablist" aria-label="Cards view" className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
              {([["review", "Review"], ["approve", `Approve${waiting ? ` ${waiting}` : ""}`], ["cards", "Browse"]] as const).map(([t, label]) => (
                <button key={t} role="tab" aria-selected={p.tab === t} className={`min-h-11 rounded-lg font-medium ${p.tab === t ? "bg-white text-slate-900 shadow-card" : "text-slate-600"}`} onClick={() => { p.setTab(t); setMenu(false); }}>{label}</button>
              ))}
            </div>
            <fieldset>
              <legend className="mb-1 font-medium text-slate-800">Session</legend>
              <div className="grid grid-cols-4 gap-1">
                {GOALS.map(([g, label]) => (
                  <button key={g} aria-pressed={goal === g} className={`min-h-11 rounded-lg border text-sm ${goal === g ? "border-brand-500 bg-brand-50 font-semibold text-brand-700" : "border-slate-200 text-slate-600"}`} onClick={() => setGoal(g)}>{label}</button>
                ))}
              </div>
              <p className="mt-1 text-xs text-slate-500">Stop with a summary after this many. You can always stop sooner: the next card waits.</p>
            </fieldset>
            <ReviewSettingsFields retention={p.retention} setRetention={p.setRetention} newPerDay={p.newPerDay} setNewPerDay={p.setNewPerDay} />
            <div className="grid grid-cols-2 gap-2">
              <button className="btn btn-secondary min-h-11" onClick={() => { setMenu(false); p.onChat(); }}><Icon name="message" /> Chat</button>
              <button className="btn btn-secondary min-h-11" onClick={() => { setMenu(false); p.onRemote(); }}>Phone as remote</button>
            </div>
          </div>
        </Sheet>
      )}
    </div>
  );
}

/** A panel from the bottom of the screen, over the page; Esc or the backdrop closes it. */
function Sheet({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  // The touch that opened it may still land on the backdrop as it ends.
  const [openedAt] = useState(() => performance.now());
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("keydown", key); prev?.focus(); };
  }, [close]);
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-backdrop" onClick={(e) => { if (e.target === e.currentTarget && performance.now() - openedAt > 400) close(); }}>
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="card-enter max-h-[85dvh] w-full select-text overflow-y-auto rounded-t-3xl bg-white px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 shadow-lift outline-none">
        <div className="mb-3 flex items-center">
          <h2 className="flex-1 text-base font-semibold text-slate-900">{title}</h2>
          <button className="btn btn-ghost min-h-11" onClick={close}>Done</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ── Review ───────────────────────────────────────────────────────────────────────────────────

type Goal = "none" | "10" | "20" | "5m";
const GOALS: [Goal, string][] = [["none", "Open"], ["10", "10 cards"], ["20", "20 cards"], ["5m", "5 min"]];
/** What this sitting has done; kept so coming back within half an hour carries on the same session. */
interface Session { spent: number; last: number; ratings: Rating[]; summary: boolean; extended: boolean }
const SESSION_KEY = "padsync.cards.session";
const RESUME_MS = 30 * 60_000;
const fresh = (): Session => ({ spent: 0, last: Date.now(), ratings: [], summary: false, extended: false });
function loadSession(): Session {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null") as Session | null;
    // Older sessions saved wall time only. Keep the grades without guessing how long they took.
    if (s && Array.isArray(s.ratings) && Date.now() - s.last < RESUME_MS) return { ...s, spent: s.spent ?? 0 };
  } catch {}
  return fresh();
}
const reached = (goal: Goal, s: Session) => !s.extended && (goal === "5m" ? s.spent >= 5 * 60_000 : goal !== "none" && s.ratings.length >= Number(goal));

const RATING_TONE: Record<Rating, string> = { 1: COLOR.bad, 2: COLOR.hard, 3: COLOR.good, 4: COLOR.info };
type Leaving = { item: QueueItem; dir: number; dx: number; dy: number };

function PhoneReview(p: PhoneCardsProps & { goal: Goal; waiting: number; setUndo(u: { run(): void } | null): void }) {
  const { now, queue, counts, item, rate, undo, nextDue } = useReview(p.cards, p.states, p.retention, p.newPerDay);
  const [session, setSession] = useState(loadSession);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  useEffect(() => {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch {}
  }, [session]);
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState === "visible") setSession(s => Date.now() - s.last < RESUME_MS ? s : fresh());
    };
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, []);
  const { onCurrent, setUndo } = p;
  useEffect(() => onCurrent(item?.card ?? null), [item?.card, onCurrent]);
  const takeBack = useCallback(async () => {
    await undo?.();
    setSession((s) => ({ ...s, ratings: s.ratings.slice(0, -1), summary: false }));
  }, [undo]);
  useEffect(() => {
    setUndo(undo ? { run: () => void takeBack() } : null);
    return () => setUndo(null);
  }, [undo, takeBack, setUndo]);

  const graded = useCallback(async (it: QueueItem, rating: Rating, tookMs: number) => {
    await rate(it, rating, tookMs);
    setSession((s) => {
      const next = { ...s, last: Date.now(), spent: s.spent + tookMs, ratings: [...s.ratings, rating] };
      return { ...next, summary: reached(p.goal, next) };
    });
  }, [rate, p.goal]);

  const done = session.ratings.length;
  const left = queue.length;
  const progress = (
    <div className="mt-2 flex items-center gap-2 text-xs tabular-nums text-slate-500" aria-label="Progress">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-200">
        <div className="h-full rounded-full bg-brand-500 transition-[width]" style={{ width: `${done + left ? (100 * done) / (done + left) : 0}%` }} />
      </div>
      <span>{left} left</span>
    </div>
  );
  const endSession = () => setSession(fresh());

  if (!p.cards.length)
    return <Message title="No cards yet">Make cards from a notebook&rsquo;s Study strip or the chat on the Mac. They show up here to review.</Message>;
  if (session.summary || !item)
    return (
      <>
        {progress}
        <Summary
          title={item ? "Session done" : "All caught up"}
          session={session}
          note={!item ? (Number.isFinite(nextDue) ? `The next card is due in ${formatInterval(nextDue - now)}.` : "Nothing is scheduled.") + (counts.unseen ? ` ${counts.unseen} new waiting for tomorrow's allowance.` : "") : `${left} still due.`}
        >
          {item && <button className="btn btn-primary min-h-12 flex-1" onClick={() => setSession((s) => ({ ...s, summary: false, extended: true }))}>Keep going</button>}
          {!item && p.waiting > 0 && <button className="btn btn-primary min-h-12 flex-1" onClick={() => p.setTab("approve")}>Approve {p.waiting} waiting</button>}
          {done > 0 && <Link to={p.backHref} className="btn btn-secondary min-h-12 flex-1" onClick={endSession}>Done</Link>}
        </Summary>
      </>
    );
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {progress}
      {leaving && (
        <Flying>
          <FlyOff key={stateId(leaving.item.card.id, leaving.item.n)} dir={leaving.dir} dx={leaving.dx} dy={leaving.dy} done={() => setLeaving(null)}>
            <CardFace card={leaving.item.card.data} n={leaving.item.n} revealed />
          </FlyOff>
        </Flying>
      )}
      <PhoneAsking
        key={stateId(item.card.id, item.n)}
        item={item}
        covered={p.covered}
        retention={p.retention}
        grade={(rating, tookMs, dx, dy) => {
          const dir = rating === 1 ? -1 : 1;
          burst(dir < 0 ? "left" : "right", RATING_TONE[rating]);
          setLeaving({ item, dir, dx, dy });
          return graded(item, rating, tookMs);
        }}
      />
    </div>
  );
}

/** Where a card flies off from: over the card's place (below the progress line). */
function Flying({ top = "top-[2.25rem]", children }: { top?: string; children: ReactNode }) {
  return <div className={`pointer-events-none absolute inset-x-0 bottom-3 z-10 ${top}`}>{children}</div>;
}

/** Buttons only a screen reader finds: the gestures, for someone who can't make them. */
function Spoken({ children }: { children: ReactNode }) {
  return <div className="sr-only">{children}</div>;
}

/** The per-card time also feeds the session goal. Pause when another app or sheet covers the card. */
function useCardTime(paused: boolean) {
  const spent = useRef(0);
  const since = useRef<number | null>(null);
  useEffect(() => {
    if (paused) return;
    const stop = () => {
      if (since.current !== null) spent.current += performance.now() - since.current;
      since.current = null;
    };
    const update = () => {
      if (document.visibilityState === "hidden") stop();
      else since.current ??= performance.now();
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => { document.removeEventListener("visibilitychange", update); stop(); };
  }, [paused]);
  return () => Math.round(spent.current + (since.current === null ? 0 : performance.now() - since.current));
}

/** One card, all by gesture: tap for the answer, then swipe left for Again or right for Good. */
function PhoneAsking({ item, covered, retention, grade }: { item: QueueItem; covered: boolean; retention: number; grade(rating: Rating, tookMs: number, dx: number, dy: number): Promise<void> }) {
  const [revealed, setRevealed] = useState(false);
  // Answered: hidden until the next card takes this one's place (or shown again if saving failed).
  const [gone, setGone] = useState(false);
  const elapsed = useCardTime(covered || gone);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{ at: number; next: Record<Rating, CardStateData> } | null>(null);
  useEffect(() => {
    let live = true;
    const at = Date.now();
    void previewAnswers(item.state, at, retention).then((next) => live && setPreview({ at, next }));
    return () => void (live = false);
  }, [item.state, retention]);
  const hint = (r: Rating) => (preview ? formatInterval(preview.next[r].due - preview.at) : "");
  const pick = (rating: Rating, dx = 0, dy = 0) => {
    if (gone) return;
    setGone(true);
    setError("");
    grade(rating, elapsed(), dx, dy).catch((e: unknown) => {
      setGone(false);
      setError(`Couldn't save the answer: ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  const side = (r: Rating): Side => ({ label: `${RATINGS[r - 1].label} ${hint(r)}`.trim(), color: RATING_TONE[r] });
  const reveal = () => setRevealed(true);
  return (
    <>
      <div className="relative my-3 min-h-0 flex-1">
        {!gone && (
          <SwipeCard
            testId="phone-card"
            scroll
            left={revealed ? side(1) : undefined}
            right={revealed ? side(3) : undefined}
            tap={revealed ? undefined : reveal}
            choose={(s, dx, dy) => pick(s === "left" ? 1 : 3, dx, dy)}
          >
            <div className="phone-card -mx-5 min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-5">
              <CardFace card={item.card.data} n={item.n} revealed={revealed} />
            </div>
            <p className="mt-3 flex shrink-0 justify-between gap-2 border-t border-slate-100 pt-3 text-sm font-semibold">
              {revealed ? (
                <>
                  <span style={{ color: RATING_TONE[1] }}>← Again {hint(1)}</span>
                  <span style={{ color: RATING_TONE[3] }}>Good {hint(3)} →</span>
                </>
              ) : <span className="w-full text-center text-slate-500">Tap the card to show the answer</span>}
            </p>
          </SwipeCard>
        )}
      </div>
      {error && <p role="alert" className="mb-2 text-sm text-rose-700">{error}</p>}
      <Spoken>
        {!revealed ? <button disabled={gone} onClick={reveal}>Show answer</button> : (
          <>
            <button disabled={gone} onClick={() => pick(1)}>Again, {hint(1)}</button>
            <button disabled={gone} onClick={() => pick(3)}>Good, {hint(3)}</button>
          </>
        )}
      </Spoken>
    </>
  );
}

function Summary({ title, session, note, children }: { title: string; session: Session; note: string; children: ReactNode }) {
  const n = session.ratings.length;
  const mins = Math.max(1, Math.round(session.spent / 60_000));
  return (
    <div className="card-enter my-3 flex flex-1 flex-col justify-center gap-4 rounded-3xl border border-slate-200 bg-white p-6 text-center shadow-card" role="status">
      <Icon name="cards" className="mx-auto text-2xl text-slate-300" />
      <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
      {n > 0 && (
        <>
          <p className="text-slate-600">{n} card{n === 1 ? "" : "s"} in {mins} min</p>
          <div className="flex justify-center gap-2 text-sm tabular-nums">
            {RATINGS.map((r) => {
              const k = session.ratings.filter((x) => x === r.rating).length;
              return k ? <span key={r.rating} className="rounded-full px-2.5 py-0.5 font-medium text-on-accent" style={{ background: RATING_TONE[r.rating] }}>{r.label} {k}</span> : null;
            })}
          </div>
        </>
      )}
      <p className="text-sm text-slate-500">{note}</p>
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <Icon name="cards" className="mb-3 text-2xl text-slate-300" />
      <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
      <p className="mt-1 text-sm text-slate-500">{children}</p>
    </div>
  );
}

// ── Approve ──────────────────────────────────────────────────────────────────────────────────

const APPROVE: Side = { label: "Approve", color: COLOR.good };
const EXCLUDE: Side = { label: "Exclude", color: COLOR.bad };

/** The approval queue's cards waiting for a first look, one at a time: right approves, left excludes. */
function PhoneApprove({ cards, setUndo, onReview }: { cards: CardEntity[]; setUndo(u: { run(): void } | null): void; onReview(): void }) {
  const list = useMemo(() => cards.filter((c) => inView(c, "pending")).sort((a, b) => (a.data.concept ?? "").localeCompare(b.data.concept ?? "", undefined, { numeric: true })), [cards]);
  const requests = useMemo(() => cards.filter((c) => inView(c, "requests")), [cards]);
  const [last, setLast] = useState<CardEntity | null>(null);
  const [leaving, setLeaving] = useState<{ card: CardEntity; dir: number; dx: number; dy: number } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const { item: card, setReturning } = useHeldCard(list, c => c.id);
  useEffect(() => {
    setUndo(last ? { run: () => void saveCards([last]).then(() => { setReturning(last.id); setLast(null); }) } : null);
    return () => setUndo(null);
  }, [last, setUndo, setReturning]);

  const decide = async (c: CardEntity, data: Partial<CardData>, dir: number, dx = 0, dy = 0) => {
    if (dir) {
      burst(dir < 0 ? "left" : "right", dir < 0 ? COLOR.bad : COLOR.good);
      setLeaving({ card: c, dir, dx, dy });
    }
    await decideCard(c, data);
    setReturning(undefined);
    setLast(c);
  };
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {leaving && (
        <Flying top="top-[3.5rem]">
          <FlyOff key={leaving.card.id} dir={leaving.dir} dx={leaving.dx} dy={leaving.dy} done={() => setLeaving(null)}>
            <CandidateBody data={leaving.card.data} />
          </FlyOff>
        </Flying>
      )}
      <div className="mt-2 flex min-h-9 items-center gap-2 text-xs tabular-nums text-slate-500">
        <span className="flex-1">{list.length} waiting{requests.length ? ` · ${requests.length} change request${requests.length === 1 ? "" : "s"}` : ""}</span>
        {requests.length > 0 && (
          <button className="btn btn-secondary btn-sm min-h-9" disabled={busy} onClick={async () => {
            setBusy(true);
            setMessage("");
            try {
              for (const id of new Set(requests.map((c) => c.notebookId))) await startConceptCards(id, "week", "revise");
              setMessage("Sent. The revised cards come back here to re-check.");
            } catch (e) {
              setMessage((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}>Send requests to the AI</button>
        )}
      </div>
      {message && <p role="status" className="mt-1 text-xs text-slate-600">{message}</p>}
      {card ? (
        <Candidate key={card.id + card.hlc} card={card} decide={decide} />
      ) : (
        <Message title="Nothing waiting">
          New cards from your notebooks wait here for a first look before they&rsquo;re scheduled.{" "}
          <button className="font-medium text-brand-700 underline" onClick={onReview}>Review due cards</button>
        </Message>
      )}
    </div>
  );
}

function Candidate({ card, decide }: { card: CardEntity; decide(c: CardEntity, data: Partial<CardData>, dir: number, dx?: number, dy?: number): Promise<void> }) {
  const [gone, setGone] = useState(false);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState("");
  const run = (data: Partial<CardData>, dir: number, dx = 0, dy = 0) => {
    if (gone) return;
    setGone(true);
    setError("");
    decide(card, data, dir, dx, dy).catch((e: unknown) => {
      setGone(false);
      setError(e instanceof Error ? e.message : String(e));
    });
  };
  const approve = (dx = 0, dy = 0) => run({ status: "approved", feedback: undefined, revisionOf: undefined }, 1, dx, dy);
  const exclude = (dx = 0, dy = 0) => run({ status: "excluded", feedback: undefined }, -1, dx, dy);
  const request = (feedback: string) => {
    if (!feedback.trim()) return;
    setAsking(false);
    run({ status: "pending", feedback: feedback.trim() }, 0);
  };
  return (
    <>
      <div className="relative my-3 min-h-0 flex-1">
        {!gone && (
          <SwipeCard testId="phone-card" scroll left={EXCLUDE} right={APPROVE} hold={() => setAsking(true)} choose={(s, dx, dy) => (s === "left" ? exclude(dx, dy) : approve(dx, dy))}>
            <div className="-mx-5 min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-5"><CandidateBody data={card.data} /></div>
            <p className="mt-3 flex shrink-0 justify-between gap-2 border-t border-slate-100 pt-3 text-sm font-semibold">
              <span style={{ color: COLOR.bad }}>← Exclude</span>
              <span className="font-normal text-slate-500">Hold to change</span>
              <span style={{ color: COLOR.good }}>Approve →</span>
            </p>
          </SwipeCard>
        )}
      </div>
      {error && <p role="alert" className="mb-2 text-sm text-rose-700">{error}</p>}
      <Spoken>
        <button disabled={gone} onClick={() => exclude()}>Exclude</button>
        <button disabled={gone} onClick={() => setAsking(true)}>Change…</button>
        <button disabled={gone} onClick={() => approve()}>Approve</button>
      </Spoken>
      {asking && (
        <Sheet title="What should change?" close={() => setAsking(false)}>
          <div className="space-y-2">
            <button className="btn btn-secondary min-h-12 w-full justify-start" onClick={() => request(QUICK.f)}>I don&rsquo;t understand this card</button>
            <button className="btn btn-secondary min-h-12 w-full justify-start" onClick={() => request(QUICK.s)}>Something is broken</button>
            <form className="space-y-2 pt-2" onSubmit={(e) => { e.preventDefault(); request(text); }}>
              <textarea className="field min-h-24 w-full text-base" aria-label="What should change" placeholder="Or say what to change" value={text} onChange={(e) => setText(e.target.value)} />
              <button className="btn btn-primary min-h-12 w-full" disabled={!text.trim()}>Request change</button>
            </form>
            <p className="text-xs text-slate-500">The AI revises it when you send the requests; it comes back here to re-check.</p>
          </div>
        </Sheet>
      )}
    </>
  );
}

function CandidateBody({ data }: { data: CardData }) {
  const cloze = data.type === "cloze";
  const warnings = data.warnings ?? [];
  return (
    <div className="phone-card space-y-3">
      <div className="flex flex-wrap gap-1.5 text-xs">
        {data.concept && <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600">{data.concept}</span>}
        {data.revisionOf && <span className="rounded bg-blue-100 px-1.5 py-0.5 font-medium text-blue-800">Revised as you asked</span>}
        {warnings.length > 0 && <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">{warnings.length} warning{warnings.length === 1 ? "" : "s"}</span>}
      </div>
      {cloze ? <ClozeText text={data.front} n={null} revealed /> : <CardText text={data.front} />}
      {(!cloze || data.back.trim()) && <div className="border-t border-slate-100 pt-3"><CardText text={data.back} /></div>}
      {warnings.length > 0 && (
        <ul className="space-y-1 text-sm">{warnings.map((w, i) => <li key={i} className={/^error/i.test(w) ? "text-rose-700" : "text-amber-800"}>{w}</li>)}</ul>
      )}
      {data.revisionOf && (
        <details className="rounded-lg bg-slate-50 p-3 text-sm">
          <summary className="min-h-8 cursor-pointer font-medium text-slate-600">Before the change</summary>
          <div className="mt-2 space-y-2 text-slate-500 line-through decoration-slate-300"><CardText text={data.revisionOf.front} /><CardText text={data.revisionOf.back} /></div>
        </details>
      )}
      {data.why && (
        <details className="rounded-lg bg-slate-50 p-3 text-sm">
          <summary className="min-h-8 cursor-pointer font-medium text-slate-600">Why this card</summary>
          <div className="mt-2"><CardText text={data.why} /></div>
        </details>
      )}
      {data.source?.quote && (
        <details className="rounded-lg bg-slate-50 p-3 text-sm">
          <summary className="min-h-8 cursor-pointer font-medium text-slate-600">Source</summary>
          <blockquote className="mt-2 border-l-2 border-slate-300 pl-3 text-slate-600"><CardText text={data.source.quote} />{data.source.cite && <footer className="mt-1 text-xs text-slate-400">— {data.source.cite}</footer>}</blockquote>
        </details>
      )}
    </div>
  );
}
