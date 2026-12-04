import "fake-indexeddb/auto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Entity } from "@/lib/types";
import { parseSync, ROOM_META_SCHEMA, SYNC_SCHEMA, SyncStore, type Sql, type SqlValue, type WireEntity } from "../worker/src/core";

// The web client against the real sync store over HTTP (PS-011, PS-042, PS-040): malformed stamps,
// two writers on one clock, and a room restored behind the device's cursor.

let sync: typeof import("@/lib/sync");
let db: typeof import("@/lib/db");
let store: SyncStore & { raw: Sql };

function room() {
  const d = new DatabaseSync(":memory:");
  const sql: Sql = {
    exec<T>(query: string, ...binds: SqlValue[]) {
      const stmt = d.prepare(query);
      const rows = stmt.columns().length ? (stmt.all(...binds) as T[]) : (stmt.run(...binds), [] as T[]);
      return { toArray: () => rows.map(r => ({ ...r })) as T[] };
    },
  };
  for (const s of [...SYNC_SCHEMA, ROOM_META_SCHEMA]) sql.exec(s);
  const transaction = <T>(fn: () => T): T => { d.exec("begin"); try { const out = fn(); d.exec("commit"); return out; } catch (e) { d.exec("rollback"); throw e; } };
  return Object.assign(new SyncStore(sql, transaction), { raw: sql });
}

const stamp = (n: number, writer = "mac") => `${1_700_000_000_000 + n}-0000-${writer}`;
const row = (id: string, hlc: string, extra: Partial<Entity> = {}) =>
  ({ id, kind: "stroke", notebookId: "nb", parentId: "sec", data: { v: id }, hlc, deleted: 0, ...extra }) as WireEntity & Omit<Entity, "dirty">;

beforeEach(async () => {
  vi.resetModules();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: undefined }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", { onLine: true });
  store = room();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== "/api/sync") return Response.json({ enabled: false });
    const parsed = parseSync(JSON.parse(String(init?.body)));
    if (!parsed.success) return Response.json({ error: parsed.error.issues }, { status: 400 });
    return Response.json(store.sync(parsed.data).result);
  }));
  db = await import("@/lib/db");
  sync = await import("@/lib/sync");
  await db.db.entities.clear();
  await db.db.meta.clear();
});
afterEach(() => { sync.stopSync(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("takes a valid remote edit over a local copy stuck on a malformed stamp", async () => {
  await db.db.entities.put({ ...row("a", "zzzz-corrupt"), data: { v: "stuck" }, dirty: 0 });
  await db.setMeta("cursor", 0);
  store.sync({ since: 0, changes: [row("a", stamp(1), { data: { v: "fixed" } })], events: [] });
  await sync.syncOnce();
  expect((await db.db.entities.get("a"))?.data).toEqual({ v: "fixed" });
});

it("stamps two tabs' writes in the same millisecond differently, and both count as this device", async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
  const first = await import("@/lib/store");
  const [a] = await first.putEntities([{ ...row("x", ""), data: { v: "tab one" } } as Entity]);
  vi.resetModules();
  const second = await import("@/lib/store");
  const [b] = await second.putEntities([{ ...row("x", ""), data: { v: "tab two" } } as Entity]);
  expect(a.hlc).not.toBe(b.hlc);
  expect(a.hlc.slice(0, 18)).toBe(b.hlc.slice(0, 18)); // same millisecond and counter
  const { hlcDevice } = await import("@/lib/activity");
  const { deviceId } = await import("@/lib/db");
  expect([hlcDevice(a.hlc), hlcDevice(b.hlc)]).toEqual([deviceId(), deviceId()]);
});

it("gives way to the room's copy when another writer used the same stamp", async () => {
  const clash = stamp(5, "dev.tab1");
  store.sync({ since: 0, changes: [row("a", clash, { data: { v: "the other tab" } })], events: [] });
  await db.setMeta("cursor", 1);
  await db.db.entities.put({ ...row("a", clash, { data: { v: "this tab" } }), dirty: 1 });
  await sync.syncOnce();
  const local = await db.db.entities.get("a");
  expect(local).toMatchObject({ hlc: clash, data: { v: "the other tab" }, dirty: 0 });
});

it("pulls a restored room again from the start, keeping its own unsent edit", async () => {
  // The room as restored: three rows, head 3, a new generation.
  store.sync({ since: 0, changes: ["a", "b", "c"].map((id, i) => row(id, stamp(i + 1))), events: [] });
  await db.setMeta("cursor", 100);
  await db.setMeta("generation", "gen-before-the-restore");
  await db.db.entities.put({ ...row("mine", stamp(50, "ipad")), dirty: 1 });

  expect(await sync.syncOnce()).toBe(true);
  expect(await db.getMeta("cursor")).toBe(4);
  expect(await db.getMeta("generation")).toBe(store.generation());
  // Every row goes up again after a restore; the room's own come back as no-ops.
  while (await sync.syncOnce()) { /* the re-push */ }
  expect((await db.db.entities.toArray()).map(e => [e.id, e.dirty]).sort()).toEqual([["a", 0], ["b", 0], ["c", 0], ["mine", 0]]);
  expect(store.sync({ since: 0, changes: [], events: [] }).result.changes.map(c => c.id)).toContain("mine");
  expect(store.head()).toBe(4);

  // The next push from another device arrives over the socket and continues from there.
  const next = store.sync({ since: 4, changes: [row("d", stamp(60))], events: [] }).broadcast!;
  await sync.applyRows(next);
  expect(await db.getMeta("cursor")).toBe(5);
  expect(await db.db.entities.get("d")).toBeDefined();
});

it("sends a restored room what it lost: rows it took after its copy, already synced here (FT-003)", async () => {
  // The room as restored from an earlier copy: it has "a" but not "later", which this device
  // pushed (and had acknowledged) before the restore, nor "theirs", another device's it pulled.
  store.sync({ since: 0, changes: [row("a", stamp(1))], events: [] });
  await db.setMeta("cursor", 9);
  await db.setMeta("generation", store.generation());
  await db.db.entities.bulkPut([
    { ...row("a", stamp(1)), dirty: 0 },
    { ...row("later", stamp(5, "ipad")), dirty: 0 },
    { ...row("theirs", stamp(6, "mac")), dirty: 0 },
    { ...row("presence-x", stamp(7), { kind: "presence" }), dirty: 0 },
  ]);
  while (await sync.syncOnce()) { /* reset, then the re-push */ }
  const inRoom = store.sync({ since: 0, changes: [], events: [] }).result.changes.map(c => c.id).sort();
  expect(inRoom).toEqual(["a", "later", "theirs"]);
  expect(store.head()).toBe(3); // "a" again was a no-op
  expect((await db.db.entities.toArray()).filter(e => e.dirty && e.kind !== "presence")).toEqual([]);
});

it("doesn't apply socket rows from another generation; it syncs instead", async () => {
  await db.setMeta("cursor", 10);
  await db.setMeta("generation", "gen-a");
  await sync.applyRows({ from: 10, to: 11, generation: "gen-b", changes: [row("z", stamp(1))] });
  expect(await db.db.entities.get("z")).toBeUndefined();
  expect(await db.getMeta("cursor")).toBe(10);
  await sync.applyRows({ from: 10, to: 11, generation: "gen-a", changes: [row("z", stamp(1))] });
  expect(await db.db.entities.get("z")).toBeDefined();
});

it("sets aside a row too large to sync, and the other notebook's edit still reaches the room (PS-038)", async () => {
  await db.setMeta("cursor", 0);
  await db.db.entities.put({ ...row("legacy", stamp(1, "dev.t1"), { kind: "section", notebookId: "big", data: { body: "漢".repeat(2_100_000) } }), dirty: 1 });
  await db.db.entities.put({ ...row("fine", stamp(2, "dev.t1"), { notebookId: "other" }), dirty: 1 });
  await sync.syncOnce();
  const inRoom = store.sync({ since: 0, changes: [], events: [] }).result.changes.map(c => c.id);
  expect(inRoom).toEqual(["fine"]);
  expect(await sync.quarantinedRows()).toEqual({ legacy: stamp(1, "dev.t1") });
  expect(sync.getSyncState().held).toBe(1);
  expect((await db.db.entities.get("legacy"))?.dirty).toBe(1);
  // Later rounds don't send it again; edited smaller (a new stamp), it goes.
  await db.db.entities.put({ ...row("next", stamp(3, "dev.t1")), dirty: 1 });
  await sync.syncOnce();
  expect(store.sync({ since: 0, changes: [], events: [] }).result.changes.map(c => c.id)).toEqual(["fine", "next"]);
  await db.db.entities.put({ ...row("legacy", stamp(4, "dev.t1"), { kind: "section", notebookId: "big", data: { body: "short now" } }), dirty: 1 });
  await sync.syncOnce();
  expect(store.sync({ since: 0, changes: [], events: [] }).result.changes.map(c => c.id)).toContain("legacy");
});

it("keeps a conflict deferred by the room unacknowledged until its winner arrives (PS-046)", async () => {
  const big = (v: string) => ({ t: v.repeat(1_800_000) });
  store.sync({ since: 0, changes: [row("a", stamp(10), { data: big("A") }), row("b", stamp(11), { data: big("B") }), row("c", stamp(12), { data: big("C") })], events: [] });
  await db.setMeta("cursor", 3);
  for (const [id, n] of [["a", 1], ["b", 2], ["c", 3]] as const) await db.db.entities.put({ ...row(id, stamp(n, "dev.t1")), dirty: 1 });
  for (let i = 0; i < 6 && (await sync.syncOnce()); i++) { /* drain */ }
  for (const id of ["a", "b", "c"]) {
    const local = await db.db.entities.get(id);
    expect(local?.dirty, id).toBe(0);
    expect((local?.data as { t: string }).t.length, id).toBe(1_800_000);
  }
});

it("batches a push by UTF-8 bytes (PS-007)", () => {
  const rows = [{ t: "漢".repeat(500_000) }, { t: "🧪".repeat(300_000) }, { t: "a" }];
  // 1.5 MB + 1.2 MB of UTF-8 (but 0.5 M + 0.6 M UTF-16 units): only the first fits 2.5 MB.
  expect(sync.withinBytes(rows, 2_500_000)).toHaveLength(1);
  expect(sync.withinBytes(rows, 3_000_000)).toHaveLength(3);
  expect(sync.withinBytes([{ t: "x".repeat(4_000_000) }, { t: "y" }], 2_500_000)).toHaveLength(1);
  expect(sync.withinBytes([{ t: "a" }, { t: "b" }], 10, 9)).toHaveLength(1);
});
