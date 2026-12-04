import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Entity } from "@/lib/types";

// The engine with the sync socket live: requests go up the socket instead of HTTP, and rows the
// room sends from other devices are applied only when they continue straight on from the cursor.
const sock = vi.hoisted(() => ({
  handlers: undefined as undefined | { onRows: (m: unknown) => void; onStatus: (s: string) => void },
  reply: vi.fn(),
  ready: vi.fn(async () => {}),
}));
vi.mock("@/lib/sync-socket", () => ({
  onRoomFrame: () => () => {},
  sendRoomFrame: () => false,
  SocketSyncError: class extends Error { constructor(readonly status: number, m: string) { super(m); } },
  startSyncSocket: (h: typeof sock.handlers) => { sock.handlers = h; return { request: (body: unknown) => sock.reply(body), ready: () => sock.ready(), stop: () => {} }; },
}));

let sync: typeof import("@/lib/sync");
let db: typeof import("@/lib/db");
let fetchMock: ReturnType<typeof vi.fn>;
const row = (id: string, hlc: string, extra: Partial<Entity> = {}): Omit<Entity, "dirty"> => ({ id, kind: "stroke", notebookId: "nb", parentId: "sec", data: { v: id }, hlc, deleted: 0, ...extra });

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: undefined }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", { onLine: true });
  fetchMock = vi.fn(async () => Response.json({ changes: [], cursor: 0, more: false }));
  vi.stubGlobal("fetch", fetchMock);
  db = await import("@/lib/db");
  sync = await import("@/lib/sync");
  await db.db.entities.clear();
  await db.setMeta("cursor", 10);
  sock.reply.mockReset();
  sock.ready.mockReset();
  sock.ready.mockImplementation(async () => {});
  sync.startSync();
  sync.stopSync();
});

afterEach(() => sync.stopSync());

/** Starts sync and lets its first scheduled round pass offline, so it can't race the test's own. */
async function startQuiet() {
  vi.stubGlobal("navigator", { onLine: false });
  sync.startSync();
  await new Promise(r => setTimeout(r, 20));
  vi.stubGlobal("navigator", { onLine: true });
}

it("applies another device's rows that continue from the cursor", async () => {
  await sync.applyRows({ from: 10, to: 12, changes: [row("a", "002"), row("b", "003")] });
  expect(await db.getMeta("cursor")).toBe(12);
  expect((await db.db.entities.get("a"))?.data).toEqual({ v: "a" });
});

it("ignores rows it already has and keeps a newer local edit", async () => {
  await db.db.entities.put({ ...row("a", "009"), dirty: 1 });
  await sync.applyRows({ from: 10, to: 11, changes: [row("a", "002")] });
  expect((await db.db.entities.get("a"))?.hlc).toBe("009");
  expect(await db.getMeta("cursor")).toBe(11);
  await sync.applyRows({ from: 5, to: 8, changes: [row("z", "001")] });
  expect(await db.db.entities.get("z")).toBeUndefined();
  expect(await db.getMeta("cursor")).toBe(11);
});

it("does not apply rows after a gap; the cursor stays for a normal sync to fill", async () => {
  await sync.applyRows({ from: 15, to: 16, changes: [row("late", "004")] });
  expect(await db.db.entities.get("late")).toBeUndefined();
  expect(await db.getMeta("cursor")).toBe(10);
});

it("sends a sync over the socket, not HTTP, and acknowledges what it sent", async () => {
  await db.db.entities.put({ ...row("mine", "005"), dirty: 1 });
  sock.reply.mockResolvedValue({ changes: [row("theirs", "006")], cursor: 14, more: false });
  await startQuiet();
  await sync.syncOnce();
  expect(sock.reply).toHaveBeenCalledWith(expect.objectContaining({ since: 10, changes: [expect.objectContaining({ id: "mine" })] }));
  expect(fetchMock.mock.calls.filter(c => c[0] === "/api/sync")).toHaveLength(0);
  expect((await db.db.entities.get("mine"))?.dirty).toBe(0);
  expect((await db.db.entities.get("theirs"))?.hlc).toBe("006");
  expect(await db.getMeta("cursor")).toBe(14);
  sync.stopSync();
});

it("keeps a cursor that rows from the socket moved past the reply's", async () => {
  await startQuiet();
  let release!: (v: unknown) => void;
  sock.reply.mockReturnValue(new Promise(r => { release = r; }));
  const round = sync.syncOnce();
  await vi.waitFor(() => expect(sock.reply).toHaveBeenCalled());
  await sync.applyRows({ from: 10, to: 20, changes: [row("x", "007")] });
  release({ changes: [], cursor: 12, more: false });
  await round;
  expect(await db.getMeta("cursor")).toBe(20);
  sync.stopSync();
});

it("falls back to HTTP when the socket drops mid-request", async () => {
  await startQuiet();
  const { SocketSyncError } = await import("@/lib/sync-socket");
  sock.reply.mockRejectedValue(new SocketSyncError(0, "closed"));
  fetchMock.mockImplementation(async () => Response.json({ changes: [], cursor: 11, more: false }));
  await sync.syncOnce();
  expect(fetchMock.mock.calls.filter(c => c[0] === "/api/sync")).toHaveLength(1);
  expect(await db.getMeta("cursor")).toBe(11);
  sync.stopSync();
});

it("does not resend over HTTP a batch the room refused", async () => {
  await startQuiet();
  const { SocketSyncError } = await import("@/lib/sync-socket");
  sock.reply.mockRejectedValue(new SocketSyncError(400, "bad"));
  await sync.syncOnce();
  expect(fetchMock.mock.calls.filter(c => c[0] === "/api/sync")).toHaveLength(0);
  expect(sync.getSyncState().status).toBe("error");
  sync.stopSync();
});

it("sends nothing from a round whose engine was stopped meanwhile", async () => {
  await db.db.entities.put({ ...row("mine", "010"), dirty: 1 });
  let release!: () => void;
  sock.ready.mockReturnValue(new Promise<void>(r => { release = r; }));
  sync.startSync();
  await vi.waitFor(() => expect(sock.ready).toHaveBeenCalled());
  // Signed out (or the tab moved on) while the round waited for the socket.
  sync.stopSync();
  release();
  await new Promise(r => setTimeout(r, 20));
  expect(sock.reply).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls.filter(c => c[0] === "/api/sync")).toHaveLength(0);
  expect((await db.db.entities.get("mine"))?.dirty).toBe(1);
});

it("starts a snapshot when a socket reply shows the room far ahead (PS-045)", async () => {
  await db.setMeta("cursor", 2);
  sock.reply.mockResolvedValue({ changes: [], cursor: 2, more: false, head: 25002 });
  await startQuiet();
  expect(await sync.syncOnce()).toBe(true);
  expect(await db.getMeta("snapshot")).toEqual({ after: 2, fresh: false });
});
