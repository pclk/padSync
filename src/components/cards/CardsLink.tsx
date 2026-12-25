import { useLiveQuery } from "dexie-react-hooks";
import { useSyncExternalStore } from "react";
import { Link } from "react-router";
import { buildQueue, cardStates, countIntroducedToday, liveCards } from "@/lib/cards";
import { useCardsPerDay } from "@/lib/settings";
import { Icon } from "../Icons";
import { formatCardsBadge } from "./format";
import { CountBadge } from "../Quiet";

export { formatCardsBadge };

const noSubscribe = () => () => {};

/** The library's way to the cards, with how many are waiting today (due and new). */
export function CardsLink({ className = "btn btn-secondary" }: { className?: string }) {
  return (
    <Link to="/cards" className={className}>
      <Icon name="cards" className="shrink-0" /><span className="flex-1 text-left">Cards</span>
      <CardsBadge />
    </Link>
  );
}

/** How many cards wait today. The count reads the local store, so it only runs in the browser. */
export function CardsBadge() {
  const browser = useSyncExternalStore(noSubscribe, () => true, () => false);
  return browser ? <Waiting /> : null;
}

function Waiting() {
  const [newPerDay] = useCardsPerDay();
  const counts = useLiveQuery(async () => {
    const [cards, states] = await Promise.all([liveCards(), cardStates()]);
    const now = Date.now();
    return cards.length ? buildQueue(cards, states, now, newPerDay, countIntroducedToday(states.values(), now)).counts : null;
  }, [newPerDay]);
  // One count (P-13, P-04): what waits today, due and new together; the split is in the tooltip.
  const badge = formatCardsBadge(counts);
  if (!badge) return null;
  return <span title={`${counts!.due} due, ${counts!.fresh} new today`}><CountBadge value={counts!.due + counts!.fresh} tone="accent" /></span>;
}
