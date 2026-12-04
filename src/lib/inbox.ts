import type { InboxFile, NativeStore } from "./native-store";

// PDFs shared to the iPad app (ios/PadSyncShare) wait in its inbox until imported. The library
// imports them as one batch, each read from the app only when its turn comes (bridge version 4),
// so one PDF at a time is in memory, and each leaves the inbox once its notebook is saved.

/** A shared PDF as a File. */
export const inboxFile = (f: InboxFile) => new File([Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0))], f.name, { type: "application/pdf" });

/** The waiting PDFs as import items (lazy where the app can read them one by one), with their inbox ids. */
export async function inboxItems(store: Pick<NativeStore, "version" | "inbox" | "inboxList" | "inboxRead">) {
  if (store.version >= 4) {
    const entries = await store.inboxList();
    return {
      ids: entries.map((e) => e.id),
      items: entries.map((e) => ({
        name: e.name,
        load: async () => {
          const f = await store.inboxRead(e.id);
          return f ? inboxFile(f) : null;
        },
      })),
    };
  }
  // An app from before version 4 sends every file at once.
  const all = await store.inbox();
  return { ids: all.map((f) => f.id), items: all.map(inboxFile) };
}

type Importer = {
  importFiles(items: (File | { name: string; load(): Promise<File | null> })[], folderId: string, asBook: boolean | undefined,
    hooks: { onCommitted(index: number, notebookId: string): void | Promise<void> }): Promise<{ started: boolean; cancelled: boolean }>;
};

/**
 * Drains the share inbox into the importer: a file leaves the inbox only once its notebook is
 * saved; a busy importer is waited for; a cancelled batch stops, leaving the rest; a share arriving
 * while it works is taken straight after. `take` is safe to call any time; `stop` ends it.
 */
export function inboxDrain(
  store: Pick<NativeStore, "version" | "inbox" | "inboxList" | "inboxRead" | "clearInbox">,
  importer: () => Importer | null,
  busy: () => boolean,
  idle: () => Promise<void>,
) {
  let taking = false, again = false, live = true;
  const later = () => void idle().then(() => { if (live) void take(); });
  async function take(): Promise<void> {
    if (taking) { again = true; return; }
    taking = true;
    try {
      do {
        again = false;
        const target = importer();
        if (!live || !target) return;
        if (busy()) return later();
        const { items, ids } = await inboxItems(store);
        if (!items.length) return;
        const result = await target.importFiles(items, "", undefined, { onCommitted: (i) => store.clearInbox([ids[i]]) });
        if (!result.started) return later();
        if (result.cancelled) return;
      } while (again);
    } catch {
      // Left in the inbox for next time.
    } finally {
      taking = false;
    }
  }
  return { take, stop: () => { live = false; } };
}
