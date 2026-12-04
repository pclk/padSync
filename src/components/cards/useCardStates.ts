"use client";

import { useEffect, useState } from "react";
import type { Transaction } from "dexie";
import { cardStates, cardsAppStore } from "@/lib/cards";
import { db } from "@/lib/db";
import { useStoreQuery } from "@/lib/store-query";
import type { CardStateEntity, Entity } from "@/lib/types";

/**
 * The review states of a deck (all decks for ""), kept up to date by the rows that change instead
 * of reloading them all: a grade, an undo or a synced change patches one entry. Read once per deck.
 * The web store's table hooks see every write in this tab (grading, undo, and sync, which runs in
 * each tab), and the rows are read back once their transaction commits. Inside the iOS app the
 * cards live in its own store, which says when it changed: there the deck is read again.
 */
export function useCardStates(notebookId: string): Map<string, CardStateEntity> | undefined {
  const [app] = useState(cardsAppStore);
  const fromApp = useStoreQuery(() => (app ? cardStates(notebookId || undefined) : Promise.resolve(undefined)), [notebookId], () => app);
  const [states, setStates] = useState<{ notebookId: string; map: Map<string, CardStateEntity> }>();

  useEffect(() => {
    if (app) return;
    let alive = true;
    let current: Map<string, CardStateEntity> | undefined;
    const changed = new Set<string>();
    const watched = new WeakSet<Transaction>();
    let flushing = Promise.resolve();
    const inScope = (row: Entity | undefined) => !!row && row.kind === "cardstate" && !row.deleted && (!notebookId || row.notebookId === notebookId);

    const flush = () => {
      flushing = flushing.then(async () => {
        if (!alive || !changed.size || !current) return;
        const ids = [...changed];
        changed.clear();
        const rows = await db.entities.bulkGet(ids);
        if (!alive || !current) return;
        const next = new Map(current);
        for (const [i, id] of ids.entries()) {
          const row = rows[i];
          if (inScope(row)) next.set(id, row as CardStateEntity);
          else next.delete(id);
        }
        current = next;
        setStates({ notebookId, map: next });
      });
    };
    const note = (id: string, trans: Transaction) => {
      changed.add(id);
      if (watched.has(trans)) return;
      watched.add(trans);
      trans.on("complete", flush);
    };
    // Every kind passes through the table's hooks: only review states matter here.
    const creating = function (this: unknown, id: string, row: Entity, trans: Transaction) {
      if (row.kind === "cardstate") note(id, trans);
    };
    const updating = function (this: unknown, _mods: object, id: string, row: Entity, trans: Transaction) {
      if (row.kind === "cardstate") note(id, trans);
    };
    const deleting = function (this: unknown, id: string, row: Entity, trans: Transaction) {
      if (row.kind === "cardstate") note(id, trans);
    };
    db.entities.hook("creating", creating);
    db.entities.hook("updating", updating);
    db.entities.hook("deleting", deleting);

    void cardStates(notebookId || undefined).then((map) => {
      if (!alive) return;
      // Changes that landed while reading are read again on top.
      current = map;
      setStates({ notebookId, map });
      flush();
    });
    return () => {
      alive = false;
      db.entities.hook("creating").unsubscribe(creating);
      db.entities.hook("updating").unsubscribe(updating);
      db.entities.hook("deleting").unsubscribe(deleting);
    };
  }, [app, notebookId]);

  if (app) return fromApp ?? undefined;
  // Another deck's states while the new one loads: none yet.
  return states?.notebookId === notebookId ? states.map : undefined;
}
