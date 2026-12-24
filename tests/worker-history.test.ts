import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MAX_REVISIONS_PER_ENTITY, REVISION_RETENTION_MS, sectionHistory } from "../worker/src/api/history";
import type { Env } from "../worker/src/api/types";
import { type Sql, type SqlValue, type WireEntity } from "../worker/src/core";
import { RoomCore } from "../worker/src/room";
import { ensureRoomSchema, MIGRATIONS, runHousekeeping } from "../worker/src/schema";

// Page history in the room (FT-014): the version each write replaced kept in entity_revisions (a
// burst of edits keeps one, a retried push none), bounded by housekeeping, added to rooms that
// already hold rows, and read by GET /api/notebooks/:id/history. tests/notebook-history.test.ts
// covers the browser's side and restoring.

function room(now: () => number) {
  const d = new DatabaseSync(":memory:");
  const sql: Sql = {
    exec<T>(query: string, ...binds: SqlValue[]) {
      const stmt = d.prepare(query);
      const rows = stmt.columns().length ? (stmt.all(...binds) as T[]) : (stmt.run(...binds), [] as T[]);
      return { toArray: () => rows.map((r) => ({ ...r })) as T[] };
    },
  };
  const transaction = <T>(fn: () => T): T => {
    d.exec("savepoint t");
    try { const out = fn(); d.exec("release t"); return out; } catch (e) { d.exec("rollback to t"); d.exec("release t"); throw e; }
  };
  const env = { SYNC_SECRET: "s", SESSION_SECRET: "s", ALLOWED_GITHUB_LOGIN: "pclk" } as Env;
  return { sql, transaction, core: new RoomCore({ sql, transaction, env, now, waitUntil: () => {}, send: () => 0, tags: () => [] }) };
}
const hlc = (ms: number, n = 0, dev = "dev1") => `${String(ms).padStart(13, "0")}-${String(n).padStart(4, "0")}-${dev}`;
const wire = (id: string, kind: WireEntity["kind"], parentId: string, data: Record<string, unknown>, at: number, deleted: 0 | 1 = 0): WireEntity =>
  ({ id, kind, notebookId: "nb", parentId, data, hlc: hlc(at), deleted });
const T0 = 1_780_000_000_000;

describe("the room keeps earlier versions", () => {
  it("keeps what a write replaced, once per burst, and serves the page's history", async () => {
    let now = T0;
    const r = room(() => now);
    const push = (...c: WireEntity[]) => r.core.store.sync({ since: 0, changes: c, events: [] });
    push(wire("s1", "section", "", { title: "Q1" }, T0), wire("a", "stroke", "s1", { pts: [1] }, T0), wire("c", "textbox", "s1", { text: "v1" }, T0));
    now += 1000; push(wire("c", "textbox", "s1", { text: "v2" }, now));
    now += 1000; push(wire("c", "textbox", "s1", { text: "v3" }, now)); // within 5 s of the last kept: coalesced
    now += 10_000; push(wire("a", "stroke", "s1", { pts: [1] }, now, 1)); // erased
    push(wire("a", "stroke", "s1", { pts: [1] }, now, 1)); // a retry: same content, nothing kept
    const h = await r.core.op("history", "section", { notebookId: "nb", sectionId: "s1" }) as ReturnType<typeof sectionHistory>;
    expect(h.current.map((v) => [v.id, v.deleted]).sort()).toEqual([["a", 1], ["c", 0], ["s1", 0]]);
    expect(h.revisions.map((v) => [v.id, (v.data as { text?: string }).text ?? null, v.deleted])).toEqual([["a", null, 0], ["c", "v1", 0]]);
    // Another page's rows aren't in it.
    push(wire("x", "stroke", "s2", { pts: [] }, now));
    expect((await r.core.op("history", "section", { notebookId: "nb", sectionId: "s1" }) as typeof h).current.some((v) => v.id === "x")).toBe(false);
  });

  it("has what's written on something a drop-down opened, and none from a page whose id starts the same", async () => {
    let now = T0;
    const r = room(() => now);
    const push = (...c: WireEntity[]) => r.core.store.sync({ since: 0, changes: c, events: [] });
    push(wire("s1", "section", "", { title: "Q1" }, T0), wire("on", "stroke", "fold-s1-0123abcd-0", { pts: [1] }, T0), wire("other", "stroke", "fold-s1-2-0123abcd-0", { pts: [1] }, T0));
    now += 10_000; push(wire("on", "stroke", "fold-s1-0123abcd-0", { pts: [1] }, now, 1), wire("other", "stroke", "fold-s1-2-0123abcd-0", { pts: [1] }, now, 1));
    const h = await r.core.op("history", "section", { notebookId: "nb", sectionId: "s1" }) as ReturnType<typeof sectionHistory>;
    expect(h.current.map((v) => [v.id, v.deleted]).sort()).toEqual([["on", 1], ["s1", 0]]);
    expect(h.revisions.map((v) => v.id)).toEqual(["on"]);
  });

  it("prunes to the newest versions of each row and the retention window", () => {
    let now = T0;
    const r = room(() => now);
    for (let i = 0; i < MAX_REVISIONS_PER_ENTITY + 10; i++) {
      now += 6_000;
      r.core.store.sync({ since: 0, changes: [wire("c", "textbox", "s1", { text: `v${i}` }, now)], events: [] });
    }
    const count = () => r.sql.exec<{ n: number }>("select count(*) as n from entity_revisions where entity_id = 'c'").toArray()[0].n;
    expect(count()).toBe(MAX_REVISIONS_PER_ENTITY + 9);
    runHousekeeping(r.core.api);
    expect(count()).toBe(MAX_REVISIONS_PER_ENTITY);
    // The newest are the ones kept.
    expect(r.sql.exec<{ data: string }>("select data from entity_revisions where entity_id = 'c' order by saved_at desc limit 1").toArray()[0].data).toBe('{"text":"v58"}');
    now += REVISION_RETENTION_MS + 60_000;
    runHousekeeping(r.core.api);
    expect(count()).toBe(0);
  });

  it("adds the table to a room already holding rows (v5 → v6)", () => {
    const d = new DatabaseSync(":memory:");
    const sql: Sql = { exec<T>(q: string, ...b: SqlValue[]) { const s = d.prepare(q); const rows = s.columns().length ? (s.all(...b) as T[]) : (s.run(...b), [] as T[]); return { toArray: () => rows }; } };
    const tx = <T>(fn: () => T) => fn();
    ensureRoomSchema(sql, tx, MIGRATIONS.filter((m) => m.version <= 5), T0);
    sql.exec("insert into entities (id, kind, notebook_id, parent_id, data, hlc, deleted, seq) values ('a', 'stroke', 'nb', 's1', '{}', ?, 0, 1)", hlc(T0));
    expect(ensureRoomSchema(sql, tx, MIGRATIONS.filter((m) => m.version <= 6), T0)).toEqual({ from: 5, to: 6, applied: 1 });
    expect(sql.exec<{ n: number }>("select count(*) as n from entities").toArray()[0].n).toBe(1);
    expect(sql.exec<{ n: number }>("select count(*) as n from entity_revisions").toArray()[0].n).toBe(0);
  });

  it("answers GET /api/notebooks/:id/history for a signed-in caller", async () => {
    const { history } = await import("../worker/src/api/history");
    const route = history.routes!.find((x) => x.path === "/api/notebooks/:id/history")!;
    expect(route.auth).toBe("session");
    const calls: unknown[] = [];
    const ctx = { url: new URL("https://p/api/notebooks/nb/history?sectionId=s1"), params: { id: "nb" }, room: async (...a: unknown[]) => (calls.push(a), { current: [], revisions: [] }) };
    const res = await route.handler(ctx as never);
    expect(res.status).toBe(200);
    expect(calls).toEqual([["history", "section", { notebookId: "nb", sectionId: "s1" }]]);
    const bad = await route.handler({ ...ctx, url: new URL("https://p/api/notebooks/nb/history") } as never);
    expect(bad.status).toBe(400);
  });
});

