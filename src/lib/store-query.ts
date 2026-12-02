"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useEffect, useState } from "react";
import type { NativeStore } from "./native-store";

/**
 * useLiveQuery for a query that reads the iOS app's own store when `store` gives one (lib/cards.ts):
 * there it re-runs whenever that store changes, as Dexie's live queries can't see it. `store` is
 * read once.
 */
export function useStoreQuery<T>(query: () => Promise<T>, deps: unknown[], store: () => NativeStore | null): T | undefined {
  const [app] = useState(store);
  const live = useLiveQuery(app ? async () => undefined : query, deps);
  const [fromApp, setFromApp] = useState<{ value: T }>();
  useEffect(() => {
    if (!app) return;
    let alive = true, latest = 0;
    const run = () => {
      const n = ++latest;
      void query().then((value) => {
        if (alive && n === latest) setFromApp({ value });
      });
    };
    run();
    const off = app.onChange(run);
    return () => {
      alive = false;
      off();
    };
    // The caller's deps decide when the query changes, as with useLiveQuery.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, ...deps]);
  return app ? fromApp?.value : live;
}
