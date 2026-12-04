import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PULL_LIMIT, SNAPSHOT_BYTES, SYNC_SCHEMA, SyncStore, type Sql, type SqlValue, type WireEntity } from "../worker/src/core";
import { makeToken, offeredTicket, sessionHeader, tokenLogin } from "../worker/src/auth";
import { createHmac } from "node:crypto";

// The Durable Object's sync store, run against node's SQLite the way the room runs it against its own.
function store() {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = {
    exec<T>(query: string, ...binds: SqlValue[]) {
      const stmt = db.prepare(query);
      const rows = /^\s*(select|with)/i.test(query) ? (stmt.all(...binds) as T[]) : (stmt.run(...binds), [] as T[]);
      return { toArray: () => rows };
    },
  };
  const transaction = <T>(fn: () => T): T => {
    db.exec("begin");
    try { const out = fn(); db.exec("commit"); return out; } catch (e) { db.exec("rollback"); throw e; }
  };
  for (const s of SYNC_SCHEMA) sql.exec(s);
  return new SyncStore(sql, transaction);
}

const row = (id: string, hlc: string, extra: Partial<WireEntity> = {}): WireEntity => ({
  id, kind: "stroke", notebookId: "nb", parentId: "sec", data: { points: [1, 2] }, hlc, deleted: 0, ...extra,
});
const push = (s: SyncStore, since: number, changes: WireEntity[]) => s.sync({ since, changes, events: [] });

describe("sync store", () => {
  it("gives each accepted write the next seq and pulls everything after a cursor", () => {
    const s = store();
    const a = push(s, 0, [row("a", "001"), row("b", "002")]);
    expect(a.result).toEqual({ changes: [], cursor: 2, more: false, head: 2 });
    expect(a.broadcast).toMatchObject({ from: 0, to: 2 });
    const other = push(s, 0, []);
    expect(other.result.changes.map(c => c.id)).toEqual(["a", "b"]);
    expect(other.result.cursor).toBe(2);
    expect(other.broadcast).toBeNull();
  });

  it("keeps the newer hlc and sends the winner back to the device that lost", () => {
    const s = store();
    push(s, 0, [row("a", "005", { data: { v: "new" } })]);
    const stale = push(s, 1, [row("a", "003", { data: { v: "old" } })]);
    expect(stale.broadcast).toBeNull();
    expect(stale.result.changes).toEqual([expect.objectContaining({ id: "a", hlc: "005", data: { v: "new" } })]);
    expect(stale.result.cursor).toBe(1);
  });

  it("treats a retried push as already done", () => {
    const s = store();
    push(s, 0, [row("a", "001")]);
    const retry = push(s, 0, [row("a", "001")]);
    expect(retry.broadcast).toBeNull();
    expect(retry.result).toEqual({ changes: [], cursor: 1, more: false, head: 1 });
    expect(s.head()).toBe(1);
  });

  it("sends only the newest of duplicate ids in one push", () => {
    const s = store();
    const r = push(s, 0, [row("a", "002"), row("a", "001")]);
    expect(r.broadcast?.changes.map(c => c.hlc)).toEqual(["002"]);
    expect(s.head()).toBe(1);
  });

  it("pages at the row limit and says there is more", () => {
    const s = store();
    push(s, 0, Array.from({ length: PULL_LIMIT + 5 }, (_, i) => row(`r${i}`, `h${String(i).padStart(4, "0")}`)));
    const first = push(s, 0, []);
    expect(first.result.changes).toHaveLength(PULL_LIMIT);
    expect(first.result.more).toBe(true);
    const second = push(s, first.result.cursor, []);
    expect(second.result.changes).toHaveLength(5);
    expect(second.result.more).toBe(false);
  });

  it("pages by size, always holding at least one row", () => {
    const s = store();
    const big = "x".repeat(1_600_000);
    push(s, 0, [row("a", "001", { data: { big } }), row("b", "002", { data: { big } }), row("c", "003")]);
    const first = push(s, 0, []);
    expect(first.result.changes.map(c => c.id)).toEqual(["a"]);
    expect(first.result.more).toBe(true);
    const second = push(s, first.result.cursor, []);
    expect(second.result.changes.map(c => c.id)).toEqual(["b", "c"]);
  });

  it("keeps tombstones as rows", () => {
    const s = store();
    push(s, 0, [row("a", "001")]);
    push(s, 1, [row("a", "002", { deleted: 1 })]);
    expect(push(s, 0, []).result.changes).toEqual([expect.objectContaining({ id: "a", deleted: 1 })]);
  });

  it("strips text Postgres would refuse", () => {
    const s = store();
    push(s, 0, [row("a", "001", { data: { text: "a\u0000b\ud800" } })]);
    expect(push(s, 0, []).result.changes[0].data).toEqual({ text: "ab�" });
  });

  it("stores events once", () => {
    const s = store();
    const ev = { id: "e1", notebookId: "nb", sectionId: null, type: "open", t: 1, device: "d", data: {} };
    s.sync({ since: 0, changes: [], events: [ev, ev] });
    s.sync({ since: 0, changes: [], events: [ev] });
    return s.verify().then(v => expect(v.events).toBe(1));
  });

  it("imports rows with their Postgres seq and starts new writes above the old head", () => {
    const s = store();
    const out = s.importRows({ rows: [{ ...row("a", "001"), seq: 7 }, { ...row("b", "002"), seq: 9 }], events: [], head: 12 });
    expect(out).toEqual({ written: 2, head: 12 });
    expect(push(s, 7, []).result.changes.map(c => c.id)).toEqual(["b"]);
    expect(push(s, 12, [row("c", "003")]).broadcast).toMatchObject({ from: 12, to: 13 });
  });

  it("does not let an import overwrite a newer row", () => {
    const s = store();
    push(s, 0, [row("a", "009")]);
    expect(s.importRows({ rows: [{ ...row("a", "001"), seq: 1 }], events: [] }).written).toBe(0);
    expect(push(s, 0, []).result.changes[0].hlc).toBe("009");
  });

});

describe("snapshots", () => {
  const snap = (s: SyncStore, q: { after?: number; upto?: number; fresh?: boolean } = {}) =>
    JSON.parse(s.snapshot({ after: q.after ?? 0, upto: q.upto, fresh: q.fresh ?? false })) as { upto: number; after: number; done: boolean; changes: WireEntity[] };

  it("gives every row after a cursor, as the pull would, in one reply", () => {
    const s = store();
    push(s, 0, [row("a", "001"), row("b", "002", { kind: "section", data: { title: "x\ny \"q\"" } }), row("c", "003")]);
    const all = snap(s);
    expect(all).toMatchObject({ upto: 3, after: 3, done: true });
    expect(all.changes).toEqual(push(s, 0, []).result.changes);
    expect(snap(s, { after: 2 }).changes.map(c => c.id)).toEqual(["c"]);
  });

  it("leaves out deleted ink for a device starting empty, but keeps deleted notebooks", () => {
    const s = store();
    push(s, 0, [row("live", "001"), row("gone", "002", { deleted: 1 }), row("nb", "003", { kind: "notebook", deleted: 1 })]);
    expect(snap(s, { fresh: true }).changes.map(c => c.id)).toEqual(["live", "nb"]);
    expect(snap(s).changes.map(c => c.id)).toEqual(["live", "gone", "nb"]);
    expect(snap(s, { fresh: true })).toMatchObject({ after: 3, done: true });
  });

  it("stops at the size limit and resumes where it stopped, up to where it began", () => {
    const s = store();
    const big = "x".repeat(SNAPSHOT_BYTES / 2);
    push(s, 0, [row("a", "001", { data: { big } }), row("b", "002", { data: { big } }), row("c", "003")]);
    const first = snap(s);
    expect(first).toMatchObject({ upto: 3, after: 2, done: false });
    expect(first.changes.map(c => c.id)).toEqual(["a", "b"]);
    // Written after the snapshot began: past `upto`, so the ordinary pull brings it.
    push(s, 3, [row("a", "004"), row("d", "005")]);
    const rest = snap(s, { after: first.after, upto: first.upto });
    expect(rest).toMatchObject({ upto: 3, after: 3, done: true });
    expect(rest.changes.map(c => c.id)).toEqual(["c"]);
    expect(push(s, rest.upto, []).result.changes.map(c => c.id)).toEqual(["a", "d"]);
  });

  it("is done at once for an empty room", () => {
    expect(snap(store())).toEqual({ upto: 0, after: 0, done: true, changes: [] });
  });
});

describe("sync tokens", () => {
  const secret = "test-secret";
  // How the admin scripts sign them with Node's crypto (worker/scripts), so the Worker accepts what they send.
  const nodeToken = (body: object) => {
    const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
    return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
  };

  it("accepts a server token and a sync ticket, each only as itself", async () => {
    const session = nodeToken({ login: "PCLK", exp: Date.now() + 60_000 });
    const ticket = nodeToken({ ws: "pclk", exp: Date.now() + 60_000 });
    expect(await tokenLogin(session, "session", secret, "pclk")).toBe("pclk");
    expect(await tokenLogin(ticket, "ticket", secret, "pclk")).toBe("pclk");
    expect(await tokenLogin(session, "ticket", secret, "pclk")).toBeNull();
    expect(await tokenLogin(ticket, "session", secret, "pclk")).toBeNull();
  });

  it("keeps the bridge's ticket apart from a device's and a server's", async () => {
    const bridge = nodeToken({ bridge: "pclk", exp: Date.now() + 60_000 });
    expect(await tokenLogin(bridge, "bridge", secret, "pclk")).toBe("pclk");
    expect(await tokenLogin(bridge, "ticket", secret, "pclk")).toBeNull();
    expect(await tokenLogin(bridge, "session", secret, "pclk")).toBeNull();
    expect(await tokenLogin(nodeToken({ ws: "pclk", exp: Date.now() + 60_000 }), "bridge", secret, "pclk")).toBeNull();
    expect(await tokenLogin(nodeToken({ login: "pclk", bridge: "pclk", exp: Date.now() + 60_000 }), "session", secret, "pclk")).toBeNull();
  });

  it("refuses expired, forged and other users' tokens", async () => {
    expect(await tokenLogin(nodeToken({ login: "pclk", exp: Date.now() - 1 }), "session", secret, "pclk")).toBeNull();
    expect(await tokenLogin(nodeToken({ login: "someone", exp: Date.now() + 60_000 }), "session", secret, "pclk")).toBeNull();
    const [payload] = nodeToken({ login: "pclk", exp: Date.now() + 60_000 }).split(".");
    expect(await tokenLogin(`${payload}.forged`, "session", secret, "pclk")).toBeNull();
    expect(await tokenLogin(await makeToken({ login: "pclk", exp: Date.now() + 60_000 }, "other"), "session", secret, "pclk")).toBeNull();
  });

  it("reads the ticket from the offered subprotocols and the session from Authorization", () => {
    expect(offeredTicket("padsync.v1, ticket.abc.def")).toBe("abc.def");
    expect(offeredTicket("padsync.v1")).toBeNull();
    expect(sessionHeader("Session abc.def")).toBe("abc.def");
    expect(sessionHeader("Bearer abc")).toBeNull();
  });
});
