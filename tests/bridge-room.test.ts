import { afterEach, expect, it, vi } from "vitest";
import { watchRoom } from "../bridge/room";

// The Mac bridge's socket to the sync room: it hears "jobs" when padSync queues one.
class FakeSocket {
  static last: FakeSocket;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string, readonly protocols: string[]) { FakeSocket.last = this; }
  send(text: string) { this.sent.push(text); }
  close() { this.closed = true; }
}
const make = (url: string, protocols: string[]) => new FakeSocket(url, protocols) as unknown as WebSocket;
const settle = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => vi.useRealTimers());

it("opens with its ticket, checks for jobs on open and on every 'jobs'", async () => {
  const onChange = vi.fn(), onCourseRequest = vi.fn(), statuses: string[] = [];
  const stop = watchRoom({ ticket: async () => ({ url: "wss://room/bridge", ticket: "abc" }), onChange, onCourseRequest, onStatus: (s) => statuses.push(s), makeSocket: make });
  await settle();
  expect(FakeSocket.last.url).toBe("wss://room/bridge");
  expect(FakeSocket.last.protocols).toEqual(["padsync.v1", "ticket.abc"]);
  FakeSocket.last.onopen?.();
  expect(onChange).toHaveBeenCalledTimes(1);
  FakeSocket.last.onmessage?.({ data: JSON.stringify({ t: "jobs" }) });
  FakeSocket.last.onmessage?.({ data: JSON.stringify({ t: "rows" }) });
  FakeSocket.last.onmessage?.({ data: JSON.stringify({ t: "course" }) });
  expect(onCourseRequest).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(statuses).toEqual(["connecting", "live"]);
  stop();
  expect(FakeSocket.last.closed).toBe(true);
});

it("reconnects after the socket drops, and when no pong comes back", async () => {
  vi.useFakeTimers();
  const tickets = vi.fn(async () => ({ url: "wss://room/bridge", ticket: "t" }));
  const stop = watchRoom({ ticket: tickets, onChange: () => {}, makeSocket: make });
  await vi.advanceTimersByTimeAsync(0);
  const first = FakeSocket.last;
  first.onopen?.();
  first.onclose?.();
  await vi.advanceTimersByTimeAsync(2000);
  expect(tickets).toHaveBeenCalledTimes(2);
  const second = FakeSocket.last;
  expect(second).not.toBe(first);
  second.onopen?.();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(second.sent).toEqual(["ping"]);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(second.closed).toBe(true);
  stop();
});

it("says disabled and polls on when padSync has no room", async () => {
  const statuses: string[] = [];
  const stop = watchRoom({ ticket: async () => null, onChange: () => {}, onStatus: (s) => statuses.push(s), makeSocket: make });
  await settle();
  expect(statuses).toEqual(["connecting", "disabled"]);
  stop();
});
