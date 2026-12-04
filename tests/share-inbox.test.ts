// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxFile } from "@/lib/native-store";

// PS-001 and PS-008 on the web side: a shared PDF leaves the iPad's inbox only once its notebook
// is saved, files are read one at a time, and a busy importer or a share arriving mid-drain is
// handled.

const made = vi.hoisted(() => ({ notebooks: [] as string[], fail: new Set<string>() }));
vi.mock("@/lib/store", () => ({
  createNotebook: vi.fn(async (title: string) => {
    if (made.fail.has(title)) throw new Error("storage full");
    made.notebooks.push(title);
    return `nb-${title}`;
  }),
}));
vi.mock("@/lib/native", () => ({ openNotebookNative: () => false }));
vi.mock("@/lib/course-jobs", () => ({ showNotice: () => {} }));

const page = (title: string) => `<!doctype html><html><head><title>${title}</title></head><body><section data-concept="c"><p>${title}</p></section></body></html>`;
const b64 = (s: string) => btoa(unescape(encodeURIComponent(s)));

/** The iPad's inbox: files by id, each read counted. */
function inbox(names: string[]) {
  const files = new Map(names.map((n) => [`id-${n}`, { id: `id-${n}`, name: `${n}.html`, base64: b64(page(n)) } as InboxFile]));
  const reads: string[] = [];
  return {
    files, reads,
    version: 4,
    inbox: async () => [...files.values()],
    inboxList: async () => [...files.values()].map(({ id, name }) => ({ id, name })),
    inboxRead: async (id: string) => { reads.push(id); return files.get(id) ?? null; },
    clearInbox: async (ids: string[]) => { for (const id of ids) files.delete(id); },
  };
}

beforeEach(() => { vi.resetModules(); made.notebooks = []; made.fail.clear(); });

describe("draining the share inbox", () => {
  it("acknowledges each file only once its notebook is saved, leaving a failed one", async () => {
    const { runImport, importBusy, whenImportIdle } = await import("@/components/PdfImport");
    const { inboxDrain } = await import("@/lib/inbox");
    const store = inbox(["first", "second"]);
    made.fail.add("second");
    const importer = { importFiles: (items: never[], into: string, asBook: boolean | undefined, hooks: never) => runImport(items, into, { local: true, asBook: !!asBook }, hooks) };
    const drain = inboxDrain(store, () => importer, importBusy, whenImportIdle);
    await drain.take();
    expect(made.notebooks).toEqual(["first"]);
    expect([...store.files.keys()]).toEqual(["id-second"]);
    expect(store.reads).toEqual(["id-first", "id-second"]); // one at a time, as each came up
  });

  it("waits for an import already running, then takes the shares", async () => {
    const { runImport, importBusy, whenImportIdle } = await import("@/components/PdfImport");
    const { inboxDrain } = await import("@/lib/inbox");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const running = runImport([{ name: "manual.html", load: async () => { await held; return new File([page("manual")], "manual.html", { type: "text/html" }); } }], "", { local: true, asBook: false });
    expect(importBusy()).toBe(true);
    const store = inbox(["a", "b"]);
    const cleared = vi.spyOn(store, "clearInbox");
    const importer = { importFiles: (items: never[], into: string, asBook: boolean | undefined, hooks: never) => runImport(items, into, { local: true, asBook: !!asBook }, hooks) };
    const drain = inboxDrain(store, () => importer, importBusy, whenImportIdle);
    await drain.take();
    expect(cleared).not.toHaveBeenCalled();
    expect(store.files.size).toBe(2);
    release();
    await running;
    await vi.waitFor(() => expect(store.files.size).toBe(0));
    expect(made.notebooks).toEqual(["manual", "a", "b"]);
    expect(cleared.mock.calls).toEqual([[["id-a"]], [["id-b"]]]);
  });

  it("takes a share that arrives while it drains, straight after", async () => {
    const { runImport, importBusy, whenImportIdle } = await import("@/components/PdfImport");
    const { inboxDrain } = await import("@/lib/inbox");
    const store = inbox(["one"]);
    const importer = {
      importFiles: async (items: never[], into: string, asBook: boolean | undefined, hooks: never) => {
        // A new share lands mid-import, and the app says so.
        store.files.set("id-late", { id: "id-late", name: "late.html", base64: b64(page("late")) });
        void drain.take();
        return runImport(items, into, { local: true, asBook: !!asBook }, hooks);
      },
    };
    const drain = inboxDrain(store, () => importer, importBusy, whenImportIdle);
    await drain.take();
    await vi.waitFor(() => expect(store.files.size).toBe(0));
    expect(made.notebooks).toContain("late");
  });

  it("says when a batch didn't start because another runs", async () => {
    const { runImport } = await import("@/components/PdfImport");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const first = runImport([{ name: "x.html", load: async () => { await held; return null; } }], "", { local: true, asBook: false });
    expect(await runImport([new File([page("y")], "y.html", { type: "text/html" })], "", { local: true, asBook: false })).toEqual({ started: false, cancelled: false, results: [] });
    release();
    expect((await first).results).toEqual([{ name: "x.html", ok: false, error: "It is no longer waiting to be imported." }]);
  });
});

describe("the native store's inbox ops (PS-008)", () => {
  it("lists without bytes and reads one file by id, null once gone", async () => {
    const { nativeStore } = await import("@/lib/native-store");
    const calls: unknown[] = [];
    const win = Object.assign(new EventTarget(), {
      padsyncNative: { version: 4, store: true },
      webkit: { messageHandlers: { padsyncStore: { postMessage: async (m: { op: string }) => { calls.push(m); return m.op === "inboxList" ? [{ id: "a", name: "a.pdf", size: 3 }] : null; } } } },
    });
    const store = nativeStore(win)!;
    expect(await store.inboxList()).toEqual([{ id: "a", name: "a.pdf", size: 3 }]);
    expect(await store.inboxRead("a")).toBeNull();
    expect(calls).toEqual([{ op: "inboxList" }, { op: "inboxRead", id: "a" }]);
  });
});
