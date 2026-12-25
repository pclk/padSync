import { useCallback, useEffect, useMemo, useState } from "react";
import { answer, buildQueue, cardRow, introducedToday, logCardEvent, restoreState, stateId, type QueueItem, type Rating } from "@/lib/cards";
import type { CardEntity, CardStateEntity } from "@/lib/types";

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
  // The prompt on screen stays until it's answered: a learning step that comes due sorts ahead of a new
  // card, and would replace the one being read (Cards.holding in the native apps).
  const [held, setHeld] = useState<string>();
  // The prompt Undo took back goes first once the queue has it again.
  const [returning, setReturning] = useState<string>();
  const find = (id: string | undefined) => (id ? queue.find((q) => stateId(q.card.id, q.n) === id) : undefined);
  const item: QueueItem | undefined = (initialCard && !last ? queue.find(({ card }) => card.id === initialCard) : undefined)
    ?? find(returning) ?? find(held) ?? queue[0];
  const current = item && stateId(item.card.id, item.n);
  if (current !== held) setHeld(current);
  if (returning && returning === current) setReturning(undefined);

  const rate = useCallback(async (it: QueueItem, rating: Rating, tookMs: number) => {
    const id = stateId(it.card.id, it.n);
    const previous = (await cardRow(id)) as CardStateEntity | undefined;
    await answer(it, rating, { retention, tookMs });
    setLast({ id, previous });
    setReturning(undefined);
    setNow(Date.now());
  }, [retention]);

  const undoLast = useCallback(async () => {
    if (!last) return;
    await restoreState(last.previous, last.id);
    await logCardEvent((await cardRow(last.id))?.notebookId ?? "", null, "card_review_undo", { state: last.id });
    setLast(null);
    // The card taken back is the one to answer now, wherever it sorts.
    setReturning(last.id);
    setNow(Date.now());
  }, [last]);

  const nextDue = useMemo(() => {
    const live = new Set(cards.filter((c) => !c.data.suspended).map((c) => c.id));
    let min = Infinity;
    for (const s of states.values()) if (s.data.reps && s.data.due > now && live.has(s.parentId)) min = Math.min(min, s.data.due);
    return min;
  }, [states, cards, now]);

  return { now, queue, counts, item, rate, undo: last ? undoLast : null, nextDue };
}
