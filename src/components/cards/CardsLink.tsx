"use client";

import { useLiveQuery } from "dexie-react-hooks";
import Link from "next/link";
import { useSyncExternalStore } from "react";
import { buildQueue, cardStates, liveCards } from "@/lib/cards";
import { useCardsPerDay } from "@/lib/settings";
import { Icon } from "../Icons";

const noSubscribe = () => () => {};

/** The library's way to the cards, with how many are waiting today (due plus new). */
export function CardsLink() {
  // The count reads IndexedDB, so it only runs in the browser (server HTML has the plain link).
  const browser = useSyncExternalStore(noSubscribe, () => true, () => false);
  return (
    <Link href="/cards" className="btn btn-secondary">
      <Icon name="cards" />Cards
      {browser && <Waiting />}
    </Link>
  );
}

function Waiting() {
  const [newPerDay] = useCardsPerDay();
  const counts = useLiveQuery(async () => {
    const [cards, states] = await Promise.all([liveCards(), cardStates()]);
    return cards.length ? buildQueue(cards, states, Date.now(), newPerDay).counts : null;
  }, [newPerDay]);
  const waiting = counts ? counts.due + counts.fresh : 0;
  if (!waiting) return null;
  return (
    <span className="rounded-full bg-brand-600 px-1.5 text-xs font-semibold tabular-nums text-on-accent" title={`${counts!.due} due, ${counts!.fresh} new today`}>
      {waiting}
    </span>
  );
}
