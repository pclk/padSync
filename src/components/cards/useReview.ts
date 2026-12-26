import { useCallback, useEffect, useMemo, useState } from "react";
import { answer, buildQueue, cardRow, introducedToday, logCardEvent, restoreState, stateId, type QueueItem, type Rating } from "@/lib/cards";
import type { CardEntity, CardStateEntity } from "@/lib/types";

/** A due card or new proposal can sort ahead of the one being read. Keep the current one
 * until it leaves the queue, unless Undo brings a specific prompt back. */
export function useHeldCard<T>(queue: T[], key: (entry: T) => string, initial?: T) {
  const [held, setHeld] = useState<string>();
  const [returning, setReturning] = useState<string>();
  const find = (id: string | undefined) => id ? queue.find(entry => key(entry) === id) : undefined;
  const item: T | undefined = find(returning) ?? find(held) ?? initial ?? queue[0];
  const current = item === undefined ? undefined : key(item);
  if (current !== held) setHeld(current);
  if (returning && returning === current) setReturning(undefined);
  return { item, setReturning };
}

/**
 * A review session over `cards`: what's due now (the clock moves on its own, so cards in a learning
 * step come back while you sit there), answering, and taking back the last answer. Shared by the
 * Mac's Review and review on the phone (PhoneCards).
 */
export function useReview(cards: CardEntity[], states: Map<string, CardStateEntity>, retention: number, newPerDay: number, initialCard?: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  // The day's new-card allowance is shared by every deck: count what's been introduced anywhere.
  const [global, setGlobal] = useState<number>();
  useEffect(() => {
    let alive = true;
    void introducedToday(now).then((n) => { if (alive) setGlobal(n); });
    return () => { alive = false; };
  }, [states, now]);
  const { queue, counts } = useMemo(() => buildQueue(cards, states, now, newPerDay, global), [cards, states, now, newPerDay, global]);
  const [last, setLast] = useState<{ id: string; previous: CardStateEntity | undefined } | null>(null);
  const initial = initialCard && !last ? queue.find(({ card }) => card.id === initialCard) : undefined;
  const { item, setReturning } = useHeldCard(queue, q => stateId(q.card.id, q.n), initial);

  const rate = useCallback(async (it: QueueItem, rating: Rating, tookMs: number) => {
    const id = stateId(it.card.id, it.n);
    const previous = (await cardRow(id)) as CardStateEntity | undefined;
    await answer(it, rating, { retention, tookMs });
    setLast({ id, previous });
    setReturning(undefined);
    setNow(Date.now());
  }, [retention, setReturning]);

  const undoLast = useCallback(async () => {
    if (!last) return;
    await restoreState(last.previous, last.id);
    await logCardEvent((await cardRow(last.id))?.notebookId ?? "", null, "card_review_undo", { state: last.id });
    setLast(null);
    // The card taken back is the one to answer now, wherever it sorts.
    setReturning(last.id);
    setNow(Date.now());
  }, [last, setReturning]);

  const nextDue = useMemo(() => {
    const live = new Set(cards.filter((c) => !c.data.suspended).map((c) => c.id));
    let min = Infinity;
    for (const s of states.values()) if (s.data.reps && s.data.due > now && live.has(s.parentId)) min = Math.min(min, s.data.due);
    return min;
  }, [states, cards, now]);

  return { now, queue, counts, item, rate, undo: last ? undoLast : null, nextDue };
}
