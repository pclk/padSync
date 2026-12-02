import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LibraryStore, QUICK_TUNNEL_RE, lecternHandler, makeTicket, tokenHash } from "../bridge/lectern";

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
  const serve = async (speak?: (text: string) => Promise<Buffer | null>) => {
    const server = http.createServer(lecternHandler(new LibraryStore(os.tmpdir()), { key, origins: ["https://p.siew.dev"], speak }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  };

  it("speaks a sentence as a WAV with a ticket, and says when speech is off", async () => {
    const said: string[] = [];
    const { server, base } = await serve(async (text) => (said.push(text), Buffer.from("RIFFwav")));
    try {
      expect((await fetch(`${base}/api/speak?text=Hi`)).status).toBe(401);
      const r = await fetch(`${base}/api/speak?text=${encodeURIComponent("Why reflexive?")}`, { headers: { authorization: `Bearer ${ticket}`, origin: "https://p.siew.dev" } });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("audio/wav");
      expect(r.headers.get("access-control-allow-origin")).toBe("https://p.siew.dev");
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
