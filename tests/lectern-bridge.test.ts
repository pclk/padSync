import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LibraryStore, QUICK_TUNNEL_RE, lecternHandler, makeTicket, runTunnel, tokenHash } from "../bridge/lectern";

// Lectern on the bridge: its library server opens only with a ticket signed with the bridge's token hash
// (padSync signs them: tests/worker-api-lectern.test.ts).

describe("bridge: the library server", () => {
  const token = "psd_" + "a".repeat(43);
  const key = tokenHash(token);
  const ticket = makeTicket({ lectern: "pclk", exp: Date.now() + 60_000 }, key);
  let root: string;
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lectern-"));
    fs.mkdirSync(path.join(root, "CS1", "sources"), { recursive: true });
    fs.mkdirSync(path.join(root, "CS1", "media", "540p"), { recursive: true });
    fs.writeFileSync(path.join(root, "CS1", "module.json"), JSON.stringify({ code: "CS1", title: "Intro", sources: [{ id: "l1", title: "Recursion", label: "L01" }] }));
    fs.writeFileSync(path.join(root, "CS1", "sources", "l1.json"), JSON.stringify({ id: "l1", words: [[0, 1, "base"], [1, 2, "case"]], examples: [{ id: "e1", label: "T1" }] }));
    fs.writeFileSync(path.join(root, "CS1", "media", "l1.mp4"), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(root, "CS1", "media", "540p", "l1.mp4"), Buffer.alloc(100, 2));
    server = http.createServer(lecternHandler(new LibraryStore(root), { key, origins: ["https://p.siew.dev"] }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses requests without a valid ticket", async () => {
    expect((await fetch(`${base}/api/library`)).status).toBe(401);
    expect((await fetch(`${base}/api/library?k=${makeTicket({ lectern: "pclk", exp: Date.now() + 60_000 }, "wrong")}`)).status).toBe(401);
    expect((await fetch(`${base}/api/library?k=${makeTicket({ lectern: "pclk", exp: Date.now() - 1 }, key)}`)).status).toBe(401);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("serves the library, recordings with ranges and quality tiers, and lets padSync's page call it", async () => {
    const lib = await fetch(`${base}/api/library`, { headers: { authorization: `Bearer ${ticket}`, origin: "https://p.siew.dev" } });
    expect(lib.headers.get("access-control-allow-origin")).toBe("https://p.siew.dev");
    expect((await lib.json()).modules[0].code).toBe("CS1");
    const src = await (await fetch(`${base}/api/source/CS1/l1?k=${ticket}`)).json();
    expect(src).toMatchObject({ tiers: [540], cuts: [], pauses: [] });
    const part = await fetch(`${base}/media/CS1/l1.mp4?k=${ticket}`, { headers: { range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect((await fetch(`${base}/media/CS1/l1.mp4?k=${ticket}&q=540`)).headers.get("content-length")).toBe("100");
    expect((await fetch(`${base}/media/CS1/..%2Fmodule.json?k=${ticket}`)).status).toBe(404);
    const other = await fetch(`${base}/api/library?k=${ticket}`, { headers: { origin: "https://evil.example" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    const hits = await (await fetch(`${base}/api/search?q=base%20case&k=${ticket}`)).json();
    expect(hits[0]).toMatchObject({ module: "CS1", source: "l1", sourceLabel: "L01" });
  });

  it("keeps progress in the library's state file, shared with Lectern's own player", async () => {
    const put = await fetch(`${base}/api/state?k=${ticket}`, { method: "PUT", body: JSON.stringify({ resume: { "CS1/l1": { v: { t: 42 }, at: 1 } } }) });
    expect((await put.json()).resume["CS1/l1"].v).toEqual({ t: 42 });
    expect(JSON.parse(fs.readFileSync(path.join(root, ".lectern-state.json"), "utf8")).resume["CS1/l1"].v).toEqual({ t: 42 });
  });

  it("reads a quick tunnel's address from cloudflared's log", () => {
    const line = "2026-12-01T10:00:00Z INF |  https://lucky-fox-a1b2.trycloudflare.com                    |";
    expect(line.match(QUICK_TUNNEL_RE)?.[0]).toBe("https://lucky-fox-a1b2.trycloudflare.com");
  });
});

describe("bridge: dialogue mode's voice", () => {
  const key = tokenHash("speak-token");
  const ticket = makeTicket({ lectern: "pclk", exp: Date.now() + 60_000 }, key);
  const serve = async (speak?: (text: string) => Promise<{ wav: Buffer; waitMs?: number; computeMs?: number } | null>) => {
    const server = http.createServer(lecternHandler(new LibraryStore(os.tmpdir()), { key, origins: ["https://p.siew.dev"], speak }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  };

  it("speaks a sentence as a WAV with a ticket, and says when speech is off", async () => {
    const said: string[] = [];
    const { server, base } = await serve(async (text) => (said.push(text), { wav: Buffer.from("RIFFwav"), waitMs: 3, computeMs: 240 }));
    try {
      expect((await fetch(`${base}/api/speak?text=Hi`)).status).toBe(401);
      const r = await fetch(`${base}/api/speak?text=${encodeURIComponent("Why reflexive?")}`, { headers: { authorization: `Bearer ${ticket}`, origin: "https://p.siew.dev" } });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("audio/wav");
      expect(r.headers.get("access-control-allow-origin")).toBe("https://p.siew.dev");
      // The latency trace reads where the time went; the page may only see it if it is exposed.
      expect(r.headers.get("server-timing")).toBe("wait;dur=3, synth;dur=240");
      expect(r.headers.get("access-control-expose-headers")).toContain("server-timing");
      expect(Buffer.from(await r.arrayBuffer()).toString()).toBe("RIFFwav");
      expect(said).toEqual(["Why reflexive?"]);
      expect((await fetch(`${base}/api/speak?text=`, { headers: { authorization: `Bearer ${ticket}` } })).status).toBe(400);
    } finally {
      server.close();
    }
    const off = await serve(async () => null);
    try {
      expect((await fetch(`${off.base}/api/speak?text=Hi`, { headers: { authorization: `Bearer ${ticket}` } })).status).toBe(503);
    } finally {
      off.server.close();
    }
  });
});

describe("bridge: a course's files for the Sources page", () => {
  const key = tokenHash("files-token");
  const ticket = makeTicket({ lectern: "pclk", exp: Date.now() + 60_000 }, key);
  let root: string, server: http.Server, base: string;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "courses-"));
    fs.mkdirSync(path.join(root, "MA1521", "Admin"), { recursive: true });
    fs.writeFileSync(path.join(root, "MA1521", "Admin", "Guide.md"), "# Guide");
    fs.writeFileSync(path.join(root, "MA1521", "page.html"), "<script>alert(1)</script>");
    fs.writeFileSync(path.join(root, "MA1521", "notes.pdf"), Buffer.from("%PDF-1.7 0123456789"));
    fs.writeFileSync(path.join(root, "MA1521", ".secret"), "hidden");
    fs.writeFileSync(path.join(root, "outside.txt"), "not a course file");
    fs.symlinkSync(path.join(root, "outside.txt"), path.join(root, "MA1521", "link.txt"));
    server = http.createServer(lecternHandler(new LibraryStore(os.tmpdir()), { key, origins: ["https://p.siew.dev"], sourcesRoot: root }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const get = (p: string, h: Record<string, string> = {}) => fetch(`${base}${p}${p.includes("?") ? "&" : "?"}k=${ticket}`, { headers: h });

  it("checks the same ticket, course path and fingerprint before inspecting a PDF", async () => {
    expect((await fetch(base+"/inspect/MA1521/notes.pdf")).status).toBe(401);
    expect((await get("/inspect/MA1521/.secret")).status).toBe(404);
    expect((await get("/inspect/MA1521/Admin/Guide.md")).status).toBe(404);
    expect((await get("/inspect/MA1521/notes.pdf?fp="+"a".repeat(64))).status).toBe(400);
  });

  it("serves a course's files with a ticket, text as plain text and with ranges", async () => {
    expect((await fetch(`${base}/files/MA1521/Admin/Guide.md`)).status).toBe(401);
    const md = await get("/files/MA1521/Admin/Guide.md");
    expect(md.status).toBe(200);
    expect(md.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await md.text()).toBe("# Guide");
    const html = await get("/files/MA1521/page.html");
    expect(html.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    const part = await get("/files/MA1521/notes.pdf", { range: "bytes=0-4" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-type")).toBe("application/pdf");
    expect(await part.text()).toBe("%PDF-");
  });

  it("refuses anything outside the course folder", async () => {
    for (const p of ["/files/MA1521/..%2Foutside.txt", "/files/MA1521/link.txt", "/files/MA1521/.secret", "/files/..%2FMA1521/notes.pdf", "/files/MA1521/Admin", "/files/NOPE/notes.pdf"]) {
      expect((await get(p)).status, p).toBe(404);
    }
  });
});

describe("bridge: the tunnel", () => {
  it("reopens a tunnel whose address stopped answering though cloudflared still runs", async () => {
    // A stand-in cloudflared: prints a new quick-tunnel address each start, then stays up.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-"));
    const bin = path.join(dir, "cloudflared");
    fs.writeFileSync(bin, `#!/bin/sh\necho "https://run-$$.trycloudflare.com" >&2\nexec sleep 30\n`, { mode: 0o755 });
    const urls: (string | null)[] = [];
    const logs: string[] = [];
    const dead = new Set<string>();
    const stop = runTunnel({
      bin, port: 1, log: (m) => logs.push(String(m)), onUrl: (u) => urls.push(u),
      check: async (u) => !dead.has(u), checkMs: 20, misses: 2, restartMs: 20,
    });
    try {
      // Allow the same time to launch the temporary executable on both starts.
      await expect.poll(() => urls.length, { timeout: 5000 }).toBe(1);
      dead.add(urls[0]!);
      await expect.poll(() => urls.filter(Boolean).length, { timeout: 5000 }).toBe(2);
      expect(urls[1]).toBeNull();
      expect(urls[2]).not.toBe(urls[0]);
      expect(logs.some((l) => l.includes("no longer answers"))).toBe(true);
    } finally {
      stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
