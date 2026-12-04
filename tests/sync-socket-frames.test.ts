import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The sync socket passes the room's other frames, such as {t: "chat"} when a chat turn changes
// (worker/src/api/jobs.ts), to whoever listens (src/components/chat/useChat.ts), and keeps sync's own.

class FakeSocket {
  static last: FakeSocket;
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: (e: { code: number }) => void;
  onerror?: () => void;
  constructor(readonly url: string, readonly protocols: string[]) {
    FakeSocket.last = this;
  }
  sent: string[] = [];
  send(text: string) { this.sent.push(text); }
  close() {}
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: true, url: "wss://room.test/ws", ticket: "t" })));
});
afterEach(() => vi.unstubAllGlobals());

it("hands chat hints to listeners while open, and rows to sync", async () => {
  const { startSyncSocket, onRoomFrame, roomSocketOpen } = await import("@/lib/sync-socket");
  const onRows = vi.fn();
  const socket = startSyncSocket({ onRows, onStatus: () => {}, onNeedsLogin: () => {} });
  await vi.waitFor(() => expect(FakeSocket.last?.url).toBe("wss://room.test/ws"));
  expect(roomSocketOpen()).toBe(false);
  FakeSocket.last.open();
  expect(roomSocketOpen()).toBe(true);
  const frames: unknown[] = [];
  const off = onRoomFrame((f) => frames.push(f));
  const deliver = (m: unknown) => FakeSocket.last.onmessage!({ data: JSON.stringify(m) });
  deliver({ t: "chat", threadId: "chat_1", at: 5 });
  deliver({ t: "rows", from: 1, to: 2, changes: [] });
  deliver({ t: "sync", id: "r9", changes: [] });
  expect(frames).toEqual([{ t: "chat", threadId: "chat_1", at: 5 }]);
  expect(onRows).toHaveBeenCalledTimes(1);
  off();
  deliver({ t: "chat", threadId: "chat_1", at: 6 });
  expect(frames).toHaveLength(1);
  socket.stop();
  expect(roomSocketOpen()).toBe(false);
});

it("keeps the room's head, generation and reset on a socket reply (PS-045)", async () => {
  const { startSyncSocket } = await import("@/lib/sync-socket");
  const before = FakeSocket.last;
  const socket = startSyncSocket({ onRows: () => {}, onStatus: () => {}, onNeedsLogin: () => {} });
  await vi.waitFor(() => expect(FakeSocket.last).not.toBe(before));
  const sent = FakeSocket.last.sent;
  FakeSocket.last.open();
  const reply = socket.request({ since: 2, changes: [], events: [] })!;
  await vi.waitFor(() => expect(sent.length).toBe(1));
  const { id } = JSON.parse(sent[0]);
  FakeSocket.last.onmessage!({ data: JSON.stringify({ t: "sync", id, changes: [], cursor: 2, more: true, head: 25002, generation: "g1", reset: true }) });
  expect(await reply).toEqual({ changes: [], cursor: 2, more: true, head: 25002, generation: "g1", reset: true });
  socket.stop();
});
