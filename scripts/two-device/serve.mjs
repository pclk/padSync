// The local Worker for the two-device checks, on http://localhost:8787 with its WebSocket working.
// Vite's server (worker/: vite dev or preview) drops WebSocket upgrades, so the sync socket never opens
// and every device falls back to HTTP polling: no live frames, slow presence. This builds the Worker
// with the current out/ (run `npm run build` first; restart this after rebuilding), runs it with
// `vite preview` on a side port, finds workerd's own port (it answers /health), and serves 8787
// straight from workerd, upgrades included. Ctrl-C stops both.
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const PORT = Number(process.env.PORT ?? 8787);
const VITE_PORT = PORT + 1;
const worker = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../worker");
execFileSync("npx", ["vite", "build"], { cwd: worker, stdio: "ignore" });
const vite = spawn("npx", ["vite", "preview", "--port", String(VITE_PORT), "--strictPort"], { cwd: worker, stdio: ["ignore", "pipe", "inherit"] });
vite.stdout.on("data", () => {});
const stop = () => { vite.kill(); process.exit(0); };
process.on("exit", () => vite.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
vite.on("exit", (code) => { console.error(`vite preview exited (${code})`); process.exit(1); });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function healthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    return res.ok && (await res.json()).ok === true;
  } catch {
    return false;
  }
}
/** workerd's ports (lsof), and the one serving the Worker. */
async function findWorkerd() {
  for (let i = 0; i < 120; i++) {
    let ports = [];
    try {
      ports = execFileSync("lsof", ["-nP", "-a", "-c", "workerd", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" })
        .split("\n").map((l) => l.match(/127\.0\.0\.1:(\d+) \(LISTEN\)/)?.[1]).filter(Boolean).map(Number);
    } catch { /* not up yet */ }
    for (const p of ports) if (await healthy(p)) return p;
    await wait(500);
  }
  throw new Error("workerd didn't come up");
}

const target = await findWorkerd();
const server = http.createServer((req, res) => {
  const out = http.request({ host: "127.0.0.1", port: target, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  out.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(out);
});
// WebSockets: replay the upgrade request to workerd and splice the two sockets together.
server.on("upgrade", (req, socket, head) => {
  const up = net.connect(target, "127.0.0.1", () => {
    // The Worker lets local pages open sockets from ALLOWED_ORIGINS (http://localhost:3000), which
    // preview doesn't take from .dev.vars; these pages are on this port.
    const headers = { ...req.headers, ...(req.headers.origin ? { origin: "http://localhost:3000" } : {}) };
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
    if (head.length) up.write(head);
    up.pipe(socket).pipe(up);
  });
  const end = () => { socket.destroy(); up.destroy(); };
  up.on("error", end);
  socket.on("error", end);
});
server.listen(PORT, "localhost", () => console.log(`Local Worker on http://localhost:${PORT} (workerd :${target})`));
