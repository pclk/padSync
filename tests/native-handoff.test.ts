// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// PS-055 and PS-056 on the web side: a notebook made in the app's web view goes to the app's own
// store at once, a browser-only one is handed over before it opens, and PDFs reach the app in chunks.

type Message = { op: string; [k: string]: unknown };
function app(reply: (m: Message) => unknown = () => null) {
  const calls: Message[] = [];
  Object.assign(window, {
    padsyncNative: { version: 5, store: true },
    webkit: { messageHandlers: { padsyncStore: { postMessage: async (m: Message) => { calls.push(m); return reply(m); } } } },
  });
  return calls;
}

beforeEach(() => vi.resetModules());
afterEach(() => { delete (window as { webkit?: unknown }).webkit; delete (window as { padsyncNative?: unknown }).padsyncNative; });

describe("notebooks made in the app's web view", () => {
  it("go to the app's store with their sections as soon as they're made", async () => {
    const calls = app((m) => (m.op === "put" ? m.entities : null));
    const { createNotebook } = await import("@/lib/store");
    const id = await createNotebook("Offline notes", [{ blocks: [], template: "dots", minHeight: 100 }, { blocks: [], template: "lines", minHeight: 100 }]);
    const put = calls.find((m) => m.op === "put")!.entities as { id: string; kind: string; notebookId: string }[];
    expect(put.map((e) => e.kind)).toEqual(["notebook", "section", "section"]);
    expect(put.every((e) => e.notebookId === id)).toBe(true);
    expect(calls.find((m) => m.op === "log")).toBeTruthy();
  });

  it("hands a browser-only notebook over before it opens", async () => {
    const { db } = await import("@/lib/db");
    await db.entities.clear();
    await db.entities.bulkPut([
      { id: "nb", kind: "notebook", notebookId: "nb", parentId: "", data: { title: "Old" }, hlc: "1", deleted: 0, dirty: 0 },
      { id: "s1", kind: "section", notebookId: "nb", parentId: "", data: { order: 1 }, hlc: "1", deleted: 0, dirty: 0 },
      { id: "gone", kind: "section", notebookId: "nb", parentId: "", data: { order: 2 }, hlc: "1", deleted: 1, dirty: 0 },
    ] as never);
    const calls = app((m) => (m.op === "get" ? null : m.op === "put" ? m.entities : null));
    const { handoffNotebookToNative } = await import("@/lib/store");
    expect(await handoffNotebookToNative("nb")).toBe(true);
    expect((calls.find((m) => m.op === "put")!.entities as { id: string }[]).map((e) => e.id).sort()).toEqual(["nb", "s1"]);
    // Already in the app: nothing to copy.
    const again = app((m) => (m.op === "get" ? { id: "nb" } : null));
    expect(await handoffNotebookToNative("nb")).toBe(true);
    expect(again.map((m) => m.op)).toEqual(["get"]);
  });
});

describe("PDFs sent to the app (PS-056)", () => {
  it("go in 4 MiB chunks, in order, then commit", async () => {
    const calls = app();
    const { nativeStore, PDF_CHUNK } = await import("@/lib/native-store");
    const blob = new Blob([new Uint8Array(PDF_CHUNK * 2 + 10)]);
    await nativeStore()!.savePdf("local-abc", blob);
    expect(calls.map((m) => [m.op, m.offset, m.reset])).toEqual([
      ["savePdfChunk", 0, true], ["savePdfChunk", PDF_CHUNK, false], ["savePdfChunk", PDF_CHUNK * 2, false], ["commitPdf", undefined, undefined],
    ]);
    expect(calls.at(-1)).toMatchObject({ id: "local-abc", size: PDF_CHUNK * 2 + 10 });
  });

  it("discards what was sent when cancelled half way", async () => {
    const controller = new AbortController();
    const calls = app((m) => { if (m.op === "savePdfChunk" && m.offset) controller.abort(); return null; });
    const { nativeStore, PDF_CHUNK } = await import("@/lib/native-store");
    await expect(nativeStore()!.savePdf("local-x", new Blob([new Uint8Array(PDF_CHUNK * 3)]), controller.signal)).rejects.toThrow();
    expect(calls.map((m) => m.op)).toEqual(["savePdfChunk", "savePdfChunk", "discardPdf"]);
  });
});
