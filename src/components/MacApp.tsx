import { useEffect, useRef } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { liveCards } from "@/lib/cards";
import { cardsNotice, cardsWaiting, notifyMac, setMacBadge } from "@/lib/mac-app";

/** Inside the Mac app only (AppShell mounts it there): the Dock badge counts the cards waiting for
 *  approval, and new ones arriving while nobody looks are a notification (lib/mac-app.ts). */
export function MacApp() {
  const waiting = useLiveQuery(async () => cardsWaiting(await liveCards()), []);
  const before = useRef<number | null>(null);
  useEffect(() => {
    if (waiting === undefined) return;
    setMacBadge(waiting);
    const notice = cardsNotice(before.current, waiting);
    if (notice) notifyMac(notice);
    before.current = waiting;
  }, [waiting]);
  return null;
}
