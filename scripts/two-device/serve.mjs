// The local Worker for the two-device checks, on http://localhost:8787 with its WebSocket working.
// Vite's server (worker/: vite dev or preview) drops WebSocket upgrades, so the sync socket never opens
// and every device falls back to HTTP polling: no live frames, slow presence. This builds the Worker
// with the current out/ (run `npm run build` first; restart this after rebuilding), runs it with
// `vite preview` on a side port, finds workerd's own port (it answers /health), and serves 8787
// straight from workerd, upgrades included. Ctrl-C stops both.
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import path from "node:path";
import { descendantPids, lsofListenPorts, procListenPorts } from "./lib.mjs";

const freePort = () => new Promise((ok) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
});
const PORT = Number(process.env.PORT ?? 8787);
const VITE_PORT = Number(process.env.PADSYNC_VITE_PORT) || await freePort();
const worker = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../worker");
const viteBin = path.join(worker, "node_modules/.bin/vite");
const runVite = existsSync(viteBin) ? viteBin : "npx";
const vitePrefix = existsSync(viteBin) ? [] : ["vite"];
if (process.env.PADSYNC_WORKER_BUILT !== "1" || !existsSync(path.join(worker, "dist"))) {
  execFileSync(runVite, [...vitePrefix, "build"], { cwd: worker, stdio: "ignore" });
}
// Its own process group, so stopping it stops vite and workerd together.
// A harness run (PADSYNC_STATE_DIR: a room of its own) may run beside the usual one.
const lock = process.env.PADSYNC_STATE_DIR ? ["--bypass-lock"] : [];
const vite = spawn(runVite, [...vitePrefix, "preview", "--port", String(VITE_PORT), "--strictPort", ...lock], { cwd: worker, stdio: ["ignore", "pipe", "inherit"], detached: true });
vite.stdout.on("data", () => {});
let stopping = false;
const killGroup = () => {
  try { process.kill(-vite.pid, "SIGTERM"); } catch { /* already gone */ }
};
const stop = () => { stopping = true; killGroup(); process.exit(0); };
process.on("exit", killGroup);
if (process.send) process.on("disconnect", stop);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
vite.on("exit", (code) => {
  if (stopping) return;
  console.error(`vite preview exited (${code})`);
  process.exit(1);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function healthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    return res.ok && (await res.json()).ok === true;
  } catch {
    return false;
  }
}
/** Ports listened on by these processes: lsof where there is one, else /proc (Linux). */
function listenPorts(pids) {
  if (!pids.length) return [];
  try {
    return lsofListenPorts(execFileSync("lsof", ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch (e) {
    if (e.code !== "ENOENT") return []; // lsof exits 1 when nothing listens yet
  }
  if (!existsSync("/proc/net/tcp")) return [];
  const inodes = new Set();
  for (const pid of pids) {
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try { const m = readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/); if (m) inodes.add(m[1]); } catch { /* closed meanwhile */ }
    }
  }
  return procListenPorts(readFileSync("/proc/net/tcp", "utf8"), inodes);
}
/** The port of the workerd this vite started (a descendant of it, answering /health), never another checkout's. */
async function findWorkerd() {
  for (let i = 0; i < 600; i++) {
    if (vite.exitCode !== null) throw new Error("vite preview exited before workerd came up");
    let pids = [];
    try { pids = descendantPids(execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }), vite.pid); } catch { /* ps failed: try again */ }
    // vite preview answers /health too (by proxy), but drops upgrades: only workerd itself will do.
    for (const p of listenPorts(pids)) if (p !== VITE_PORT && (await healthy(p))) return p;
    await wait(100);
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
server.listen(PORT, "localhost", () => {
  const base = `http://localhost:${server.address().port}`;
  console.log(`Local Worker on ${base} (workerd :${target})`);
  process.send?.({ base });
});
