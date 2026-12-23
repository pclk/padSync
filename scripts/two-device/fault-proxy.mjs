// A per-client fault proxy for the native harness (FT-003): each device talks to the local Worker
// through its own port here, so one device can be taken offline, or lose just its socket, while the
// other carries on. Every HTTP request and socket frame is logged in order.
import http from "node:http";
import net from "node:net";

/**
 * Starts a proxy on `port` (0 for any) in front of the Worker on `target` for the client `name`.
 * Returns `{ port, setOffline(on), dropSocket(), log, clearLog(), retarget(port), close() }`.
 */
export async function faultProxy({ name, target, port = 0, cookie = null }) {
  // `cookie` ("name=value"): added to requests that carry none, signing in a client that can't be
  // given one (the native app's web view against a local Worker); the app's own requests send theirs.
  const withCookie = (headers) => (cookie && !headers.cookie ? { ...headers, cookie } : headers);
  let offline = false;
  let upstream = target;
  const log = [];
  const sockets = new Set();
  const note = (e) => log.push({ ts: Date.now(), client: name, ...e });

  const faults = [];
  const server = http.createServer((req, res) => {
    // When the request arrived: a response logged later may belong to a request made before.
    const startedAt = Date.now();
    const fault = faults.find((f) => f.times > 0 && f.method === req.method && f.path.test(req.url));
    if (fault) {
      fault.times--;
      note({ method: req.method, path: req.url, status: fault.status, injected: true });
      req.resume();
      res.writeHead(fault.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "injected fault" }));
      return;
    }
    if (offline) {
      note({ method: req.method, path: req.url, status: "offline" });
      req.socket.destroy();
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const out = http.request({ host: "127.0.0.1", port: upstream, path: req.url, method: req.method, headers: withCookie(req.headers) }, (r) => {
        note({ method: req.method, path: req.url, status: r.statusCode, bytes: body.length, startedAt, ...syncSummary(req.url, body) });
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      out.on("error", () => {
        note({ method: req.method, path: req.url, status: 502 });
        res.writeHead(502);
        res.end();
      });
      out.end(body);
    });
  });

  // Sockets: the upgrade is relayed raw, frames parsed on the way through for the log.
  server.on("upgrade", (req, client, head) => {
    if (offline) {
      note({ method: "GET", path: req.url, status: "offline", ws: "refused" });
      client.destroy();
      return;
    }
    const up = net.connect(upstream, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(withCookie(req.headers)).map(([k, v]) => `${k}: ${v}`), "", ""];
      up.write(lines.join("\r\n"));
      if (head?.length) up.write(head);
      note({ method: "GET", path: req.url, ws: "open" });
      const pair = { client, up };
      sockets.add(pair);
      const sniff = (dir) => { let buf = Buffer.alloc(0); return (c) => { buf = Buffer.concat([buf, c]); buf = frames(buf, (f) => note({ ws: dir, ...f })); }; };
      const fromClient = sniff("up"), fromServer = sniff("down");
      let upgraded = false;
      client.on("data", (c) => { up.write(c); fromClient(c); });
      up.on("data", (c) => {
        client.write(c);
        if (!upgraded) {
          const end = c.indexOf("\r\n\r\n");
          if (end >= 0) { upgraded = true; if (end + 4 < c.length) fromServer(c.subarray(end + 4)); }
          return;
        }
        fromServer(c);
      });
      const close = () => {
        if (!sockets.delete(pair)) return;
        note({ ws: "closed", path: req.url });
        client.destroy();
        up.destroy();
      };
      client.on("close", close);
      up.on("close", close);
      client.on("error", close);
      up.on("error", close);
    });
    up.on("error", () => client.destroy());
  });

  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  const dropSocket = () => { for (const { client, up } of [...sockets]) { client.destroy(); up.destroy(); } };
  return {
    port: server.address().port,
    log,
    clearLog: () => { log.length = 0; },
    clearFaults: () => { faults.length = 0; },
    setOffline(on) {
      offline = on;
      note({ control: on ? "offline" : "online" });
      if (on) dropSocket();
    },
    dropSocket() { note({ control: "dropSocket" }); dropSocket(); },
    /** The next `times` requests matching `method` and `path` (a RegExp) answer `status` without reaching the Worker. */
    failNext({ method, path, status = 503, times = 1 }) { faults.push({ method, path, status, times }); note({ control: "fault", method, path: String(path), status, times }); },
    /** Points at another Worker port (after the room was restored and its Worker restarted). */
    retarget(p) { upstream = p; },
    openSockets: () => sockets.size,
    close: () => new Promise((ok) => { dropSocket(); server.close(() => ok()); }),
  };
}

/** What a sync request carried: how many changes, and the cursor it pulled from. */
function syncSummary(url, body) {
  if (!url?.startsWith("/api/sync") || !body.length) return {};
  try {
    const j = JSON.parse(body.toString("utf8"));
    return { sync: true, changes: j.changes?.length ?? 0, since: j.since };
  } catch {
    return {};
  }
}

/**
 * Reads whole WebSocket frames off `buf`, calling `each` with `{ frameType, bytes, t, changes }` for
 * each; returns what's left of an incomplete one. Masked client frames are unmasked to read `t`.
 */
export function frames(buf, each) {
  for (;;) {
    if (buf.length < 2) return buf;
    const op = buf[0] & 0x0f, masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f, off = 2;
    if (len === 126) { if (buf.length < 4) return buf; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) return buf; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const maskAt = off;
    if (masked) off += 4;
    if (buf.length < off + len) return buf;
    let payload = buf.subarray(off, off + len);
    if (masked) {
      const mask = buf.subarray(maskAt, maskAt + 4);
      payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
    }
    const frame = { frameType: { 1: "text", 2: "binary", 8: "close", 9: "ping", 10: "pong" }[op] ?? `op${op}`, bytes: len };
    if (op === 1) {
      try {
        const j = JSON.parse(payload.toString("utf8"));
        frame.t = j.t;
        if (Array.isArray(j.changes)) frame.changes = j.changes.length;
        if (Array.isArray(j.body?.changes)) frame.changes = j.body.changes.length;
        if (j.cursor !== undefined) frame.ackCursor = j.cursor;
      } catch { /* not JSON */ }
    }
    each(frame);
    buf = buf.subarray(off + len);
  }
}
