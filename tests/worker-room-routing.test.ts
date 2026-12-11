import { expect, it } from "vitest";
import { PDF_PART_BYTES, type StoredPdf } from "../worker/src/api/files";
import { makeToken, PROTOCOL } from "../worker/src/auth";
import type { WireEntity } from "../worker/src/core";
import { MAX_INK_FRAME } from "../worker/src/room";
import { fakeR2 } from "./helpers/r2";
import { testRoom, type TestRoom } from "./helpers/room";

// The production room and front door (worker/src/room.ts) as tests/helpers/room.ts runs them (PS-078):
// the PDF sweep after a notebook is deleted, the socket protocol, and the Worker's own routes.

const notebook = (id: string, deleted: 0 | 1, hlc: string): WireEntity => ({ id, kind: "notebook", notebookId: id, parentId: "", data: {}, hlc: `1700000000000-${hlc.padStart(4, "0")}-dev`, deleted });

/** A finished PDF for `notebookId`, uploaded through the real routes. */
async function storedPdf(t: TestRoom, notebookId: string) {
  const bytes = new Uint8Array(1000);
  bytes.set(new TextEncoder().encode("%PDF-"));
  const post = (body: unknown) => t.fetch("/api/pdfs", { method: "POST", as: "session", body: JSON.stringify(body) });
  const { id, urls } = await (await post({ action: "create", notebookId, name: "A.pdf", size: bytes.length, pageCount: 1, sha256: "a".repeat(64) })).json<{ id: string; urls: string[] }>();
  for (const [i, url] of urls.entries()) expect((await t.fetch(url, { method: "PUT", body: bytes.slice(i * PDF_PART_BYTES, (i + 1) * PDF_PART_BYTES) })).status).toBe(200);
  expect((await post({ action: "complete", id })).status).toBe(200);
  return id;
}

for (const via of ["http", "socket"] as const) {
  it(`sweeps a deleted notebook's PDF after a sync over ${via}`, async () => {
    const r2 = fakeR2();
    const t = testRoom({ FILES: r2 as unknown as R2Bucket });
    const ws = t.connect();
    const push = async (changes: WireEntity[]) => {
      if (via === "http") return t.fetch("/api/sync", { method: "POST", as: "session", body: JSON.stringify({ since: 0, changes, events: [] }) });
      t.message(ws, JSON.stringify({ t: "sync", id: 1, body: { since: 0, changes, events: [] } }));
    };
    await push([notebook("nb1", 0, "1"), notebook("keep", 0, "1")]);
    const gone = await storedPdf(t, "nb1"), kept = await storedPdf(t, "keep");
    await Promise.all(t.pending);
    t.pending.length = 0;
    expect(r2.objects.size).toBe(2);

    await push([notebook("nb1", 1, "2")]);
    expect(t.pending.length).toBeGreaterThan(0);
    await Promise.all(t.pending);
    expect(await t.op<StoredPdf | null>("files", "get", { id: gone })).toBeNull();
    expect(await t.op<StoredPdf | null>("files", "get", { id: kept })).not.toBeNull();
    expect(r2.objects.size).toBe(1);
  });
}

it("answers the pusher first, broadcasts to the others, relays live frames and ignores the bridge", () => {
  const t = testRoom();
  const [a, b, bridge] = [t.connect(), t.connect(), t.connect("bridge")];
  t.message(a, JSON.stringify({ t: "sync", id: 7, body: { since: 0, changes: [notebook("nb", 0, "1")], events: [] } }));
  expect(a.frames).toHaveLength(1);
  expect(a.frames[0]).toMatchObject({ t: "sync", id: 7, cursor: 1 });
  expect(b.frames).toEqual([expect.objectContaining({ t: "rows", to: 1 })]);
  expect(bridge.frames).toEqual([]);

  for (const kind of ["ink", "view", "dialogue", "cards"]) t.message(a, JSON.stringify({ t: kind, n: 1 }));
  expect(b.frames.slice(1).map(f => (f as { t: string }).t)).toEqual(["ink", "view", "dialogue", "cards"]);
  expect(a.frames).toHaveLength(1); // never echoed back

  const before = b.frames.length;
  t.message(a, JSON.stringify({ t: "ink", pad: "x".repeat(MAX_INK_FRAME) }));
  expect(b.frames).toHaveLength(before);

  // A bridge socket can't sync or relay.
  t.message(bridge, JSON.stringify({ t: "sync", id: 1, body: { since: 0, changes: [notebook("evil", 0, "9")], events: [] } }));
  t.message(bridge, JSON.stringify({ t: "ink" }));
  expect(bridge.frames).toEqual([]);
  expect(b.frames).toHaveLength(before);

  t.message(a, "not json");
  expect(a.frames.at(-1)).toEqual({ t: "error", error: "bad json" });
  t.message(a, JSON.stringify({ t: "sync", id: 2, body: { nope: true } }));
  expect(a.frames.at(-1)).toMatchObject({ t: "sync", id: 2, status: 400 });
});

it("relays a page callout from the Mac's bridge to every device, never storing it", async () => {
  const t = testRoom();
  const [a, b, bridge] = [t.connect(), t.connect(), t.connect("bridge")];
  t.message(a, JSON.stringify({ t: "sync", id: 1, body: { since: 0, changes: [notebook("nb1", 0, "1")], events: [] } }));
  const before = await (await t.fetch("/api/sync", { method: "POST", as: "session", body: JSON.stringify({ since: 0, changes: [], events: [] }) })).json<{ changes: unknown[]; cursor: number }>();
  const [na, nb] = [a.frames.length, b.frames.length];
  const callout = { t: "page_callout", id: "c1", sectionId: "s1", conceptId: "C5.1", anchor: "C5.1", badgeText: "This step", at: 1 };
  t.message(bridge, JSON.stringify(callout));
  expect(a.frames.slice(na)).toEqual([callout]);
  expect(b.frames.slice(nb)).toEqual([callout]);
  expect(bridge.frames).toEqual([]);
  // A device's callout goes to the others like live ink.
  t.message(a, JSON.stringify({ ...callout, id: "c2" }));
  expect((b.frames.at(-1) as { id: string }).id).toBe("c2");
  // From the bridge: only callouts, only small ones.
  t.message(bridge, JSON.stringify({ t: "ink", n: 1 }));
  t.message(bridge, JSON.stringify({ ...callout, pad: "x".repeat(MAX_INK_FRAME) }));
  t.message(bridge, "not json");
  expect((b.frames.at(-1) as { id: string }).id).toBe("c2");
  // Nothing was stored: the room's rows and cursor are as they were.
  const after = await (await t.fetch("/api/sync", { method: "POST", as: "session", body: JSON.stringify({ since: 0, changes: [], events: [] }) })).json<{ changes: unknown[]; cursor: number }>();
  expect(after.cursor).toBe(before.cursor);
  expect(after.changes).toEqual(before.changes);
});

it("routes the Worker's own paths: health, old links, origins and socket tickets", async () => {
  const t = testRoom();
  expect(await (await t.worker("/health")).json()).toEqual({ ok: true });
  for (const path of ["/import", "/prompt"]) {
    const r = await t.worker(path);
    expect([r.status, r.headers.get("location")]).toEqual([307, "https://p.siew.dev/"]);
  }
  expect((await t.worker("/ws", { headers: { origin: "https://evil.test", upgrade: "websocket" } })).status).toBe(403);
  const ticket = (body: Record<string, unknown>) => makeToken({ ...body, exp: Date.now() + 60_000 }, t.env.SYNC_SECRET);
  const open = async (path: string, token: string | null) =>
    (await t.worker(path, { headers: { upgrade: "websocket", ...(token ? { "sec-websocket-protocol": `${PROTOCOL}, ticket.${token}` } : {}) } })).status;
  expect(await open("/ws", null)).toBe(401);
  expect(await open("/ws", await ticket({ ws: "someone-else" }))).toBe(401);
  expect(await open("/ws", await ticket({ bridge: "pclk" }))).toBe(401); // a bridge ticket is not a device's
  expect(await open("/bridge", await ticket({ ws: "pclk" }))).toBe(401);
  // Valid tickets reach the room (here without a socket runtime, so not a 101).
  expect(await open("/ws", await ticket({ ws: "pclk" }))).not.toBe(401);
  expect(await open("/bridge", await ticket({ bridge: "pclk" }))).not.toBe(401);
  expect((await t.worker("/admin/verify")).status).toBe(401);
  expect((await t.worker("/nowhere")).status).toBe(401);
});
