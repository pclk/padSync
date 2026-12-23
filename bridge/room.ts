// The bridge's socket to the sync room (worker/src/index.ts, /bridge). The room says "jobs" whenever
// padSync queues one, so a new job starts at once; the socket stays open with no renewals. It can't sync or read notebooks. Uses only erasable syntax, like the rest of bridge/.

export type RoomTicket = { url: string; ticket: string };
export type LiveStatus = "connecting" | "live" | "fallback" | "disabled";

const PING_MS = 60_000;
const PONG_TIMEOUT_MS = 15_000;

export function watchRoom(o: {
  /** A fresh ticket from padSync (/api/bridge/live), or null when the room isn't set up. */
  ticket: (signal: AbortSignal) => Promise<RoomTicket | null>;
  onChange: () => void;
  onCourseRequest?: () => void;
  onStatus?: (status: LiveStatus) => void;
  /** Awaited before each connect (the bridge waits out the Mac's dark wakes, bridge/wake.ts). */
  ready?: (signal: AbortSignal) => Promise<void>;
  /** Tests pass a fake. */
  makeSocket?: (url: string, protocols: string[]) => WebSocket;
  /**
   * A way to send a frame to the student's devices while the socket is open (null when it isn't):
   * only ephemeral frames the room passes on, like a page callout (worker/src/room.ts).
   */
  onSender?: (send: ((text: string) => boolean) | null) => void;
}): () => void {
  const makeSocket = o.makeSocket ?? ((url, protocols) => new WebSocket(url, protocols));
  let stopped = false;
  let generation = 0;
  let ws: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let pongDue: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let failures = 0;
  const status = (s: LiveStatus) => {
    if (!stopped) o.onStatus?.(s);
  };
  const clear = () => {
    generation++;
    clearTimeout(timer);
    clearInterval(ping);
    clearTimeout(pongDue);
    request?.abort();
    request = undefined;
    const old = ws;
    ws = undefined;
    o.onSender?.(null);
    if (old) {
      old.onopen = old.onmessage = old.onerror = old.onclose = null;
      try { old.close(1000); } catch { /* already closed */ }
    }
  };
  const failed = () => {
    if (stopped) return;
    clear();
    status("fallback");
    timer = setTimeout(() => void connect(), Math.min(60_000, 2000 * 2 ** Math.min(failures++, 5)));
  };

  async function connect() {
    clear();
    if (stopped) return;
    status("connecting");
    const current = generation;
    try {
      request = new AbortController();
      if (o.ready) await o.ready(request.signal);
      if (current !== generation) return;
      const t = await o.ticket(AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
      if (current !== generation) return;
      if (!t) {
        status("disabled");
        timer = setTimeout(() => void connect(), 5 * 60_000);
        return;
      }
      const socket = makeSocket(t.url, ["padsync.v1", `ticket.${t.ticket}`]);
      ws = socket;
      socket.onopen = () => {
        if (current !== generation) return;
        failures = 0;
        status("live");
        o.onSender?.((text) => {
          if (current !== generation || socket.readyState !== 1) return false;
          socket.send(text);
          return true;
        });
        // Whatever was queued while the socket was down.
        o.onChange();
        ping = setInterval(() => {
          socket.send("ping");
          clearTimeout(pongDue);
          // A sleeping Mac leaves the socket looking open; no pong means it's gone.
          pongDue = setTimeout(() => { if (current === generation) failed(); }, PONG_TIMEOUT_MS);
        }, PING_MS);
      };
      socket.onmessage = (e) => {
        if (current !== generation) return;
        if (e.data === "pong") return clearTimeout(pongDue);
        try {
          const kind = (JSON.parse(String(e.data)) as { t?: string }).t;
          if (kind === "jobs") o.onChange();
          if (kind === "course") o.onCourseRequest?.();
        } catch { /* not ours */ }
      };
      socket.onerror = () => { if (current === generation) failed(); };
      socket.onclose = () => { if (current === generation) failed(); };
    } catch {
      if (current === generation) failed();
    }
  }

  void connect();
  return () => {
    stopped = true;
    clear();
  };
}
