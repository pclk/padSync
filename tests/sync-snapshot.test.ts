import "fake-indexeddb/auto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, getMeta, setMeta } from "@/lib/db";
import { snapshotOnce, syncOnce } from "@/lib/sync";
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
    expect(snapshots).toEqual(["/api/sync/snapshot?after=0&fresh=1"]);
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
    const total = SNAPSHOT_GAP + 5000;
    for (let i = 0; i < total; i += 1000) {
      await pushFromMac(Array.from({ length: Math.min(1000, total - i) }, (_, j) => row(`r${i + j}`, String(i + j).padStart(6, "0"), { data: {} })));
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
