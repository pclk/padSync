import "fake-indexeddb/auto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, getMeta, setMeta } from "@/lib/db";
import { getSyncState, snapshotOnce, syncOnce } from "@/lib/sync";
import { SNAPSHOT_GAP } from "@/lib/sync-policy";
import type { Entity } from "@/lib/types";
import { workerApi, type WorkerApi } from "./helpers/worker-api";

// Catching up from a snapshot (src/lib/sync.ts snapshotOnce) against the Worker's routes
// (tests/helpers/worker-api.ts): a device starting empty, one whose cursor was reset, and one far behind.

let api: WorkerApi;
let snapshots: string[] = [];

beforeAll(() => {
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url.startsWith("/api/sync/snapshot")) snapshots.push(url);
    return api.fetch(url, { method: init.method ?? "GET", as: "session", body: init.body });
  });
});
afterAll(() => vi.unstubAllGlobals());

beforeEach(async () => {
  api = await workerApi();
  snapshots = [];
  await Promise.all([db.entities.clear(), db.events.clear(), db.meta.clear()]);
});

/** A real clock stamp for a short fixture one ("005" → 5 ms later), keeping their order. */
const stamp = (h: string) => (/^\d{1,6}$/.test(h) ? `${1_700_000_000_000 + Number(h)}-0000-dev` : h);
const row = (id: string, hlc: string, over: Partial<Entity> = {}) =>
  ({ id, kind: "stroke", notebookId: "nb", parentId: "s1", data: { pts: [1, 2] }, hlc: stamp(hlc), deleted: 0, ...over }) as Omit<Entity, "dirty">;

/** Another device's push. */
const pushFromMac = (changes: Omit<Entity, "dirty">[]) => api.call("POST", "/api/sync", { since: 0, changes, events: [] });

async function drain() {
  let step: boolean | null;
  while ((step = await snapshotOnce())) void step;
  return step;
}

describe("snapshots", () => {
  it("fills a device that never synced without the deleted ink, then syncs as usual from the room's head", async () => {
    await pushFromMac([
      row("nb", "0001", { kind: "notebook", parentId: "", data: { title: "Maths" } }),
      row("live", "0002"),
      row("erased", "0003", { deleted: 1 }),
      row("old", "0004", { kind: "notebook", notebookId: "old", parentId: "", deleted: 1 }),
    ]);
    expect(await drain()).toBeNull();
    // Its notebooks and cards first (FT-042), then everything to the same head.
    expect(snapshots).toEqual(["/api/sync/snapshot?after=0&fresh=1&kinds=folder%2Cnotebook%2Ccard%2Ccardstate", "/api/sync/snapshot?after=0&upto=4&fresh=1"]);
    expect((await db.entities.toArray()).map((e) => [e.id, e.dirty]).sort()).toEqual([["live", 0], ["nb", 0], ["old", 0]]);
    expect(await getMeta("cursor")).toBe(4);
    expect(await getMeta("snapshot")).toBeUndefined();
    await pushFromMac([row("live", "0005", { deleted: 1 })]);
    await syncOnce();
    expect((await db.entities.get("live"))?.deleted).toBe(1);
  });

  it("keeps deleted ink for a device that already holds the server's rows (a reset cursor)", async () => {
    await pushFromMac([row("erased", "0003", { deleted: 1 })]);
    await db.entities.put({ ...row("erased", "0001"), dirty: 0 });
    expect(await drain()).toBeNull();
    expect(snapshots).toEqual(["/api/sync/snapshot?after=0"]);
    expect((await db.entities.get("erased"))?.deleted).toBe(1);
  });

  it("falls back to the ordinary pull on a server without snapshots", async () => {
    await pushFromMac([row("a", "0001")]);
    const real = api.fetch;
    api.fetch = (path, init) => (path.startsWith("/api/sync/snapshot") ? Promise.resolve(new Response("", { status: 404 })) : real(path, init));
    expect(await snapshotOnce()).toBe(true);
    expect(await snapshotOnce()).toBeNull();
    expect(await getMeta("cursor")).toBe(0);
    await syncOnce();
    expect(await db.entities.get("a")).toBeTruthy();
  });

  it("switches a device far behind from pages to a snapshot from its cursor", async () => {
    // Still more than SNAPSHOT_GAP behind after the first page.
    // RoomCore initializes SYNC_SCHEMA in its constructor with cachedHead=null, so seeding directly
    // before the first sync avoids 25 HTTP/Zod round trips while exercising the real pull/snapshot path.
    const total = SNAPSHOT_GAP + 5000;
    api.sql("begin");
    try {
      for (let i = 0; i < total; i += 500) {
        const n = Math.min(500, total - i);
        const placeholders = Array.from({ length: n }, () => "(?,'stroke','nb','s1','{}',?,0,?)").join(",");
        const binds: (string | number)[] = [];
        for (let j = 0; j < n; j++) {
          const idx = i + j;
          binds.push(`r${idx}`, stamp(String(idx).padStart(6, "0")), idx + 1);
        }
        api.sql(`insert into entities (id, kind, notebook_id, parent_id, data, hlc, deleted, seq) values ${placeholders}`, ...binds);
      }
      api.sql("insert into meta (key, value) values ('head', ?) on conflict(key) do update set value = excluded.value", total);
      api.sql("commit");
    } catch (e) {
      api.sql("rollback");
      throw e;
    }
    await setMeta("cursor", 0);
    expect(await snapshotOnce()).toBeNull();
    expect(await syncOnce()).toBe(true);
    const afterPage = await getMeta<number>("cursor");
    expect(await getMeta("snapshot")).toEqual({ after: afterPage, fresh: false });
    expect(await drain()).toBeNull();
    expect(snapshots).toEqual([`/api/sync/snapshot?after=${afterPage}`]);
    expect(await getMeta("cursor")).toBe(total);
    expect(await db.entities.count()).toBe(total);
  });
});

describe("cards first on a fresh device (FT-042)", () => {
  const card = (id: string, hlc: string, notebookId = "deck") => row(id, hlc, { kind: "card", notebookId, parentId: "", data: { front: id, back: "b", createdAt: 1 } });
  const state = (id: string, hlc: string, cardId: string) => row(id, hlc, { kind: "cardstate", notebookId: "deck", parentId: cardId, data: { due: 1, reps: 1 } });

  it("has the deck after the first reply, before any ink, and ends with every row once", async () => {
    // A long ink history first, the deck last (as a Mac that's had years of notes before making cards).
    const ink = Array.from({ length: 300 }, (_, i) => row(`ink${i}`, String(i + 1).padStart(6, "0"), { data: { pts: Array(200).fill(1) } }));
    await pushFromMac([row("nb", "000000", { kind: "notebook", notebookId: "nb", parentId: "", data: { title: "Maths" } }), ...ink]);
    await pushFromMac([row("deck", "000400", { kind: "notebook", notebookId: "deck", parentId: "", data: { title: "Deck" } }), card("due", "000401"), card("later", "000402"), state("st-due", "000403", "due")]);
    expect(await snapshotOnce()).toBe(true);
    const kinds = new Set((await db.entities.toArray()).map((e) => e.kind));
    expect([...kinds].sort()).toEqual(["card", "cardstate", "notebook"]);
    expect((await db.entities.where("kind").equals("card").count())).toBe(2);
    expect(await getMeta("cursor")).toBeUndefined(); // not caught up yet
    // The library is here; the badge says pages are still coming (performance plan 2.9).
    expect(getSyncState().hydrating).toMatchObject({ after: 0, rows: 0 });
    expect(await drain()).toBeNull();
    expect(getSyncState().hydrating).toBeNull();
    expect(await db.entities.count()).toBe(1 + 300 + 4);
    expect(await getMeta("cursor")).toBe(305);
  });

  it("a card changed between the two passes ends up at its newest", async () => {
    await pushFromMac([card("c", "000001"), row("ink", "000002")]);
    expect(await snapshotOnce()).toBe(true);
    await pushFromMac([card("c", "000003")]);
    expect(await drain()).toBeNull();
    await syncOnce();
    expect((await db.entities.get("c"))?.hlc).toBe(stamp("000003"));
  });

  it("asks the room for the deck's kinds only", async () => {
    await pushFromMac([card("c", "000001"), row("ink", "000002")]);
    const reply = (await api.call("GET", "/api/sync/snapshot?after=0&kinds=card,cardstate")).body as unknown as { changes: Entity[]; done: boolean };
    expect(reply.changes.map((c) => c.id)).toEqual(["c"]);
    expect(reply.done).toBe(true);
    const bad = await api.fetch("/api/sync/snapshot?after=0&kinds=card,evil'--", { method: "GET", as: "session" });
    expect(bad.status).toBe(400);
  });
});
