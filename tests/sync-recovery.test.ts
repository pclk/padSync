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
  expect((await db.db.entities.toArray()).map(e => [e.id, e.dirty]).sort()).toEqual([["a", 0], ["b", 0], ["c", 0], ["mine", 0]]);
  expect(store.sync({ since: 0, changes: [], events: [] }).result.changes.map(c => c.id)).toContain("mine");

  // The next push from another device arrives over the socket and continues from there.
  const next = store.sync({ since: 4, changes: [row("d", stamp(60))], events: [] }).broadcast!;
  await sync.applyRows(next);
  expect(await db.getMeta("cursor")).toBe(5);
  expect(await db.db.entities.get("d")).toBeDefined();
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
