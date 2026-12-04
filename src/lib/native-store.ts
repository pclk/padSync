// Phase 4 groundwork: inside the native iPad app the web screens can read and write the app's
// own SQLite store (ios/PadSync/Web/StoreBridge.swift) instead of waiting for the server to carry
// native ink into Dexie. The app sets `window.padsyncNative.store` and answers on the
// `padsyncStore` message handler; each postMessage returns a promise with the reply.
// The library uses it for handwriting search; the rest is the adapter the library will switch to.

import type { Entity, EntityKind, PadEvent } from "./types";

interface ReplyHandler { postMessage(message: unknown): Promise<unknown> }

interface NativeWindow {
  padsyncNative?: { version?: number; store?: boolean };
  webkit?: { messageHandlers?: { padsyncStore?: ReplyHandler } };
}

export const NATIVE_CHANGE_EVENT = "padsync-native-change";
/** The app has PDFs shared to it (the Share sheet) waiting to be imported. */
export const NATIVE_INBOX_EVENT = "padsync-inbox";

/** A PDF shared to the app, as base64. */
export interface InboxFile {
  id: string;
  name: string;
  base64: string;
}

/** A shared PDF waiting, without its bytes (version 4). */
export interface InboxEntry {
  id: string;
  name: string;
  size?: number;
}

export interface ListOptions {
  kind?: EntityKind;
  parentId?: string;
  includeDeleted?: boolean;
}

/** A notebook whose handwriting contains the search, and the line it was found on. */
export interface InkHit {
  notebookId: string;
  sectionId: string;
  line: string;
}

export interface NativeStore {
  /** The bridge's version: 3 added `list` by kind alone (no notebook) and `log`; 4, inboxList and inboxRead. */
  version: number;
  get(id: string): Promise<Entity | undefined>;
  /** Without a notebook (version 3), every notebook's rows of `options.kind`. */
  list(notebookId: string | undefined, options?: ListOptions): Promise<Entity[]>;
  notebooks(): Promise<Entity<"notebook">[]>;
  /** The app stamps a fresh hlc, marks the rows dirty and syncs them; resolves to what it stored. */
  put(entities: Entity[]): Promise<Entity[]>;
  /** Adds events to the app's log, sent by its sync (version 3). */
  log(events: PadEvent[]): Promise<void>;
  /** Notebooks whose ink (read on the iPad by HandwritingIndex) contains the query, one hit each. */
  searchInk(query: string): Promise<InkHit[]>;
  /** PDFs shared to the app and not yet imported, all with their bytes (older apps; see inboxList). */
  inbox(): Promise<InboxFile[]>;
  /** The waiting PDFs' names only (version 4): their bytes come one at a time from inboxRead. */
  inboxList(): Promise<InboxEntry[]>;
  /** One waiting PDF's bytes (version 4); null once it's gone. */
  inboxRead(id: string): Promise<InboxFile | null>;
  /** Forgets shared PDFs once their import has started. */
  clearInbox(ids: string[]): Promise<void>;
  /** Calls back whenever the native store changes (local writes or sync). Returns an unsubscribe. */
  onChange(callback: () => void): () => void;
}

/** The native store, or null outside the app (or in an app build without the store bridge). */
export function nativeStore(win: unknown = typeof window === "undefined" ? undefined : window): NativeStore | null {
  const w = win as (NativeWindow & Pick<Window, "addEventListener" | "removeEventListener">) | undefined;
  const handler = w?.webkit?.messageHandlers?.padsyncStore;
  if (!w || !handler || !w.padsyncNative?.store) return null;
  const call = (message: Record<string, unknown>) => handler.postMessage(message);
  return {
    version: w.padsyncNative.version ?? 1,
    async get(id) {
      return ((await call({ op: "get", id })) as Entity | null) ?? undefined;
    },
    async list(notebookId, options = {}) {
      return (await call({ op: "list", ...(notebookId === undefined ? {} : { notebookId }), ...options })) as Entity[];
    },
    async notebooks() {
      return (await call({ op: "notebooks" })) as Entity<"notebook">[];
    },
    async put(entities) {
      if (entities.length === 0) return [];
      return (await call({ op: "put", entities })) as Entity[];
    },
    async log(events) {
      if (events.length) await call({ op: "log", events });
    },
    async searchInk(query) {
      return (await call({ op: "searchInk", query })) as InkHit[];
    },
    async inbox() {
      return (await call({ op: "inbox" })) as InboxFile[];
    },
    async inboxList() {
      return (await call({ op: "inboxList" })) as InboxEntry[];
    },
    async inboxRead(id) {
      return ((await call({ op: "inboxRead", id })) as InboxFile | null) ?? null;
    },
    async clearInbox(ids) {
      if (ids.length) await call({ op: "clearInbox", ids });
    },
    onChange(callback) {
      const listener = () => callback();
      w.addEventListener(NATIVE_CHANGE_EVENT, listener);
      return () => w.removeEventListener(NATIVE_CHANGE_EVENT, listener);
    },
  };
}
