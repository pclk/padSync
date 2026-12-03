"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { buildQueue, cardsAppStore, cardStates, liveCards } from "@/lib/cards";
import { useStoreQuery } from "@/lib/store-query";
import { useCardsPerDay } from "@/lib/settings";
import { Icon } from "../Icons";
import { formatCardsBadge } from "./format";

export { formatCardsBadge };

const noSubscribe = () => () => {};

/** The library's way to the cards, with how many are waiting today (due and new). */
export function CardsLink() {
  // The count reads the local store, so it only runs in the browser (server HTML has the plain link).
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
  const counts = useStoreQuery(async () => {
    const [cards, states] = await Promise.all([liveCards(), cardStates()]);
    return cards.length ? buildQueue(cards, states, Date.now(), newPerDay).counts : null;
  }, [newPerDay], cardsAppStore);
  const badge = formatCardsBadge(counts);
  if (!badge) return null;
  return (
    <span className="whitespace-nowrap rounded-full bg-brand-600 px-2 py-0.5 text-xs font-semibold tabular-nums text-on-accent" title={`${counts!.due} due, ${counts!.fresh} new today`}>
      {badge}
    </span>
  );
}
