"use client";
import { useEffect, useRef, useState } from "react";
import { cancelAsk, OUTBOX_EVENT, queuedAsks, type QueuedAsk } from "@/lib/offline-ask";

/** Questions asked offline in this notebook, waiting to be sent (FT-032), each with Cancel. */
export function QueuedAsks({ notebookId, onDelivered }: { notebookId: string; onDelivered(): void }) {
  const [items, setItems] = useState<QueuedAsk[]>([]);
  const delivered = useRef(onDelivered);
  useEffect(() => { delivered.current = onDelivered; });
  useEffect(() => {
    let live = true;
    let before = 0;
    const load = () => void queuedAsks(notebookId).then((q) => {
      if (!live) return;
      // Fewer waiting than before: some were sent; the chat shows them now.
      if (q.length < before) delivered.current();
      before = q.length;
      setItems(q);
    });
    load();
    window.addEventListener(OUTBOX_EVENT, load);
    return () => { live = false; window.removeEventListener(OUTBOX_EVENT, load); };
  }, [notebookId]);
  if (!items.length) return null;
  return (
    <ul className="mx-3 mb-2 space-y-1" aria-label="Waiting to send" data-queued-asks>
      {items.map((q) => (
        <li key={q.clientRequestId} className="flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm" data-queued={q.status}>
          <span className="min-w-0 flex-1">
            <span className="font-medium text-slate-800">{q.status === "failed" ? "Couldn't send" : "Queued (offline)"}</span>
            <span className="block truncate text-slate-600">{q.question || "Voice message"}</span>
            {q.error && <span className="block text-xs text-rose-700">{q.error}</span>}
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancelAsk(q.clientRequestId)}>Cancel</button>
        </li>
      ))}
    </ul>
  );
}
