import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PDF_BYTES as APP_MAX, PDF_PART_BYTES as APP_PART } from "../src/lib/pdf-meta";
import { MAX_PDF_BYTES, PDF_PART_BYTES, pdfKey, pdfMetadata, sweepPdfs, type StoredPdf } from "../worker/src/api/files";
import { makeToken } from "../worker/src/auth";
import { SyncStore } from "../worker/src/core";
import { fakeR2 } from "./helpers/r2";
import { testRoom, type TestRoom } from "./helpers/room";

// Notebook PDFs in the Worker, on R2: the contract of the Next route they replace
// (tests/pdf-import.test.ts), with this Worker's signed URLs where S3's presigned ones were.

const meta = { notebookId: "book", name: "Examples.pdf", size: 24_300_000, pageCount: 149, sha256: "a".repeat(64) };
afterEach(() => vi.useRealTimers());

function setup() {
  const r2 = fakeR2();
  const t = testRoom({ FILES: r2 as unknown as R2Bucket });
  return { t, r2 };
}
const post = (t: TestRoom, body: unknown, init: RequestInit & { as?: "session" | "none" } = {}) =>
  t.fetch("/api/pdfs", { method: "POST", as: "session", body: JSON.stringify(body), ...init });
async function create(t: TestRoom, over: Partial<typeof meta> = {}) {
  const r = await post(t, { action: "create", ...meta, ...over });
  expect(r.status).toBe(200);
  return r.json<{ id: string; urls: string[] }>();
}
const PATTERN_251 = (() => {
  const p = new Uint8Array(251 * 256);
  for (let i = 0; i < p.length; i++) p[i] = i % 251;
  return p;
})();
const pdfBytes = (size: number, head = "%PDF-") => {
  const b = new Uint8Array(size);
  for (let at = 0; at < size; at += PATTERN_251.length) {
    b.set(at + PATTERN_251.length <= size ? PATTERN_251 : PATTERN_251.subarray(0, size - at), at);
  }
  b.set(new TextEncoder().encode(head));
  return b;
};
/** Creates and uploads a PDF of `bytes` through the signed part URLs. */
async function upload(t: TestRoom, bytes: Uint8Array, notebookId = "book") {
  const { id, urls } = await create(t, { notebookId, size: bytes.length });
  for (const [i, url] of urls.entries()) {
    const res = await t.fetch(url, { method: "PUT", body: bytes.slice(i * PDF_PART_BYTES, (i + 1) * PDF_PART_BYTES) });
    expect(res.status).toBe(200);
  }
  return id;
}
const row = (t: TestRoom, id: string) => t.op<StoredPdf | null>("files", "get", { id });

it("keeps the app's limits", () => {
  expect([MAX_PDF_BYTES, PDF_PART_BYTES]).toEqual([APP_MAX, APP_PART]);
});

it("requires a session, refuses device tokens and cross-origin writes", async () => {
  const { t } = setup();
  expect((await t.fetch("/api/pdfs?id=x")).status).toBe(401);
  expect((await t.fetch("/api/pdfs", { method: "POST", bearer: "psd_test", body: "{}" })).status).toBe(403);
  expect((await post(t, {}, { headers: { origin: "https://evil.test" } })).status).toBe(403);
});

it("creates a multipart upload with one signed part URL per 8 MiB, and no download until complete", async () => {
  const { t, r2 } = setup();
  const { id, urls } = await create(t);
  expect(urls).toHaveLength(3);
  expect(urls[0]).toMatch(new RegExp(`^https://p\\.siew\\.dev/api/pdfs/${id}/parts/1\\?exp=\\d+&sig=`));
  const stored = await row(t, id);
  expect(stored).toMatchObject({ key: await pdfKey("pclk", id), ready: false, notebookId: "book", size: meta.size });
  expect(stored!.key).not.toBe(await pdfKey("foreign", id));
  await expect(pdfKey("pclk", "../bad")).rejects.toThrow();
  expect([...r2.uploads.values()].map(u => u.key)).toEqual([stored!.key]);
  expect((await t.fetch(`/api/pdfs?id=${id}`, { as: "session" })).status).toBe(404);
});

it("validates metadata and reports missing storage", async () => {
  const { t } = setup();
  for (const patch of [{ size: MAX_PDF_BYTES + 1 }, { size: 0 }, { pageCount: 0 }, { pageCount: 2001 }, { sha256: "bad" }, { name: "\u0000.pdf" }, { notebookId: "../book" }]) {
    expect(pdfMetadata.safeParse({ ...meta, ...patch }).success).toBe(false);
    expect((await post(t, { action: "create", ...meta, ...patch })).status).toBe(400);
  }
  expect((await post(t, { action: "complete", id: "not-a-uuid" })).status).toBe(400);
  const bare = testRoom();
  expect((await post(bare, { action: "create", ...meta })).status).toBe(503);
  expect((await bare.fetch("/api/pdfs?id=x", { as: "session" })).status).toBe(503);
});

it("uploads parts, checks them on complete, and serves the PDF with ranges", async () => {
  const { t, r2 } = setup();
  const bytes = pdfBytes(PDF_PART_BYTES * 2 + 1000);
  const { id, urls } = await create(t, { size: bytes.length });
  const complete = () => post(t, { action: "complete", id });
  // Wrong size, a forged or reused signature, and a part past the end are refused.
  expect((await t.fetch(urls[0], { method: "PUT", body: bytes.slice(0, 10) })).status).toBe(400);
  expect((await t.fetch(urls[0].replace(/sig=./, "sig=x"), { method: "PUT", body: bytes.slice(0, PDF_PART_BYTES) })).status).toBe(403);
  expect((await t.fetch(urls[0].replace("/parts/1", "/parts/2"), { method: "PUT", body: bytes.slice(0, PDF_PART_BYTES) })).status).toBe(403);
  for (const [i, url] of urls.slice(0, 2).entries()) expect((await t.fetch(url, { method: "PUT", body: bytes.slice(i * PDF_PART_BYTES, (i + 1) * PDF_PART_BYTES) })).status).toBe(200);
  expect((await complete()).status).toBe(400);
  expect((await t.fetch(urls[2], { method: "PUT", body: bytes.slice(2 * PDF_PART_BYTES) })).status).toBe(200);
  expect(await (await complete()).json()).toEqual({ ready: true });
  expect((await row(t, id))?.ready).toBe(true);
  expect(r2.uploads.size).toBe(0);
  expect(await (await complete()).json()).toEqual({ ready: true });
  expect((await post(t, { action: "abort", id })).status).toBe(409);
  // A finished upload takes no more parts.
  expect((await t.fetch(urls[0], { method: "PUT", body: bytes.slice(0, PDF_PART_BYTES) })).status).toBe(404);

  const got = await t.fetch(`/api/pdfs?id=${id}`, { as: "session" });
  const { url, size, sha256 } = await got.json<{ url: string; size: number; sha256: string }>();
  expect({ size, sha256 }).toEqual({ size: bytes.length, sha256: meta.sha256 });
  expect(url).toMatch(new RegExp(`^https://p\\.siew\\.dev/api/pdfs/${id}/file\\?exp=\\d+&sig=`));
  const file = await t.fetch(url);
  expect(file.status).toBe(200);
  expect(file.headers.get("content-type")).toBe("application/pdf");
  expect(file.headers.get("content-length")).toBe(String(bytes.length));
  expect(Buffer.compare(new Uint8Array(await file.arrayBuffer()), bytes)).toBe(0);
  const part = await t.fetch(url, { headers: { range: "bytes=0-4" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe(`bytes 0-4/${bytes.length}`);
  expect(new TextDecoder().decode(await part.arrayBuffer())).toBe("%PDF-");
  const tail = await t.fetch(url, { headers: { range: "bytes=-10" } });
  expect(tail.headers.get("content-range")).toBe(`bytes ${bytes.length - 10}-${bytes.length - 1}/${bytes.length}`);
  expect((await t.fetch(url, { headers: { "if-none-match": file.headers.get("etag")! } })).status).toBe(304);
  const head = await t.fetch(url, { method: "HEAD" });
  expect([head.status, head.headers.get("content-length")]).toEqual([200, String(bytes.length)]);
  // The download URL is for this PDF only.
  expect((await t.fetch(url.replace(id, "other"))).status).toBe(403);
});

it("expires upload and download URLs", async () => {
  const { t } = setup();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
  const id = await upload(t, pdfBytes(1000));
  expect((await post(t, { action: "complete", id })).status).toBe(200);
  const { url } = await (await t.fetch(`/api/pdfs?id=${id}`, { as: "session" })).json<{ url: string }>();
  const { urls } = await create(t, { size: 1000 });
  vi.setSystemTime(Date.now() + 301_000);
  expect((await t.fetch(url)).status).toBe(403);
  expect((await t.fetch(urls[0], { method: "PUT", body: pdfBytes(1000) })).status).toBe(200);
  vi.setSystemTime(Date.now() + 3_600_000);
  expect((await t.fetch(urls[0], { method: "PUT", body: pdfBytes(1000) })).status).toBe(403);
});

it("refuses to finish an upload that isn't a PDF", async () => {
  const { t } = setup();
  const id = await upload(t, pdfBytes(1000, "bad!!"));
  expect((await post(t, { action: "complete", id })).status).toBe(400);
  expect((await row(t, id))?.ready).toBe(false);
  expect((await t.fetch(`/api/pdfs?id=${id}`, { as: "session" })).status).toBe(404);
});

it("aborts pending uploads, removing the object and the row", async () => {
  const { t, r2 } = setup();
  const { id } = await create(t);
  const key = (await row(t, id))!.key;
  expect(await (await post(t, { action: "abort", id })).json()).toEqual({ cancelled: true });
  expect(r2.calls.slice(-2)).toEqual([`abort ${key}`, `delete ${key}`]);
  expect(r2.uploads.size).toBe(0);
  expect(await row(t, id)).toBeNull();
  expect((await post(t, { action: "abort", id })).status).toBe(404);
});

it("stores a PDF first kept on one device under the id its pages already use", async () => {
  const { t, r2 } = setup();
  const id = "local-3qy2VWfxPzs_yTC0KPmyH", bytes = pdfBytes(PDF_PART_BYTES + 100);
  const start = (over: Record<string, unknown> = {}) => post(t, { action: "create", ...meta, size: bytes.length, id, ...over });
  // Only a kept PDF's own id: nobody chooses a server id, or a path.
  for (const bad of ["11111111-1111-4111-8111-111111111111", "local-", "local-../x", `local-${"a".repeat(95)}`]) expect((await start({ id: bad })).status).toBe(400);
  expect((await t.fetch(`/api/pdfs?id=${id}`, { as: "session" })).status).toBe(404);

  // The Mac sleeps after one part. The next try starts again and leaves no second upload behind.
  const first = await (await start()).json<{ id: string; urls: string[] }>();
  expect(first.id).toBe(id);
  expect((await t.fetch(first.urls[0], { method: "PUT", body: bytes.slice(0, PDF_PART_BYTES) })).status).toBe(200);
  const { urls } = await (await start()).json<{ urls: string[] }>();
  expect(r2.uploads.size).toBe(1);
  expect((await post(t, { action: "complete", id })).status).toBe(400);
  for (const [i, url] of urls.entries()) expect((await t.fetch(url, { method: "PUT", body: bytes.slice(i * PDF_PART_BYTES, (i + 1) * PDF_PART_BYTES) })).status).toBe(200);
  expect(await (await post(t, { action: "complete", id })).json()).toEqual({ ready: true });
  const { url } = await (await t.fetch(`/api/pdfs?id=${id}`, { as: "session" })).json<{ url: string }>();
  expect(Buffer.compare(new Uint8Array(await (await t.fetch(url)).arrayBuffer()), bytes)).toBe(0);

  // Asked again: already there. Other bytes never replace it.
  expect(await (await start()).json()).toEqual({ id, urls: [], ready: true });
  expect((await start({ sha256: "b".repeat(64) })).status).toBe(409);
  expect((await row(t, id))?.ready).toBe(true);
  expect(r2.objects.size).toBe(1);
});

it("keeps one version of a scanned course PDF while any course still uses its fingerprint", async () => {
  const { t } = setup();
  const store = new SyncStore(t.room.sql, t.room.transaction);
  const id = `source-${meta.sha256}`, bytes = pdfBytes(1000);
  const start = (over = {}) => post(t, { ...meta, action: "create", id, name: "Week 1.PDF", size: bytes.length, ...over });
  for (const patch of [{ size: 50_000_000 }, { name: "Recording.mp4" }, { sha256: "b".repeat(64) }]) {
    expect((await start(patch)).status).toBe(400);
  }
  const { urls } = await (await start()).json<{ urls: string[] }>();
  expect((await t.fetch(urls[0], { method: "PUT", body: bytes })).status).toBe(200);
  expect((await post(t, { action: "complete", id })).status).toBe(200);
  expect(await (await start({ notebookId: "other" })).json()).toEqual({ id, urls: [], ready: true });
  await Promise.all(t.pending);
  const now = Date.now();
  t.setNow(now + 31 * 86_400_000);
  const sync = (state: string, hlc: string) => store.sync({ since: 0, events: [], changes: [
    { id: "other", kind: "folder", notebookId: "other", parentId: "", data: { course: { code: "CS" } }, hlc, deleted: 0 },
    { id: "slides", kind: "source", notebookId: "other", parentId: "", data: { state, fingerprint: meta.sha256 }, hlc, deleted: 0 },
  ] });
  notebooks(t, [["live", 0]]);
  sync("processed", `${now}-0001-test`);
  expect(await t.op("files", "unreachable", { limit: 20 })).toEqual([]);
  sync("deleted", `${now}-0002-test`);
  expect(await t.op("files", "unreachable", { limit: 20 })).toMatchObject([{ id }]);
});

it("keeps a course PDF a notebook is drawn on after the course file is gone", async () => {
  const { t, r2 } = setup();
  const store = new SyncStore(t.room.sql, t.room.transaction);
  const id = `source-${meta.sha256}`, bytes = pdfBytes(1000);
  const { urls } = await (await post(t, { ...meta, action: "create", id, name: "Week 1.pdf", size: bytes.length })).json<{ urls: string[] }>();
  await t.fetch(urls[0], { method: "PUT", body: bytes });
  expect((await post(t, { action: "complete", id })).status).toBe(200);
  await Promise.all(t.pending);
  const now = Date.now(), days = (n: number) => now + n * 86_400_000;
  // No course names the file any more; a notebook made from it does.
  const notebook = (deleted: 0 | 1, hlc: string) => store.sync({ since: 0, events: [], changes: [
    { id: "nb", kind: "notebook", notebookId: "nb", parentId: "", data: { title: "Week 1" }, hlc, deleted },
    { id: "p1", kind: "section", notebookId: "nb", parentId: "", data: { order: 1, pdf: { documentId: id, page: 1 } }, hlc: `${now}-0001-ipad`, deleted: 0 },
  ] });
  notebook(0, `${now}-0001-ipad`);
  const call = <T,>(op: string, args?: unknown) => t.op<T>("files", op, args);
  const sweep = (day: number) => { t.setNow(days(day)); return sweepPdfs(r2 as unknown as R2Bucket, call); };
  expect(await sweep(31)).toBe(0);
  // Still used, so the pages aren't searched again until 30 days on.
  expect(await t.op("files", "unreachable", { limit: 20 })).toEqual([]);
  // Deleted, but Recently deleted can still bring it back; then it can't.
  notebook(1, `${days(50)}-0001-ipad`);
  expect(await sweep(62)).toBe(0);
  expect(await sweep(93)).toBe(1);
  expect(r2.objects.size).toBe(0);
});

it("doesn't restart a kept PDF's upload while a sweep is deleting it", async () => {
  const { t, r2 } = setup();
  const id = "local-swept";
  expect((await post(t, { action: "create", ...meta, id })).status).toBe(200);
  await t.op("files", "beginCancel", { id });
  expect((await post(t, { action: "create", ...meta, id })).status).toBe(409);
  expect(r2.uploads.size).toBe(1);
});

/** Notebooks in the room, as devices sync them. */
function notebooks(t: TestRoom, list: [string, 0 | 1][]) {
  const store = new SyncStore(t.room.sql, t.room.transaction);
  store.sync({ since: 0, events: [], changes: list.map(([id, deleted]) => ({ id, kind: "notebook", notebookId: id, parentId: "", data: {}, hlc: "1", deleted })) });
}

it("sweeps PDFs of deleted notebooks, stale pending uploads and never-synced notebooks only", async () => {
  const { t, r2 } = setup();
  new SyncStore(t.room.sql, t.room.transaction);
  const now = Date.now(), ids: Record<string, string> = {};
  for (const [notebookId, age] of [["live", 31], ["gone", 0], ["unsynced", 31], ["fresh", 0], ["pending", 0], ["stale", 2]] as const) {
    t.setNow(now - age * 86_400_000);
    ids[notebookId] = notebookId === "stale" || notebookId === "pending" ? (await create(t, { notebookId, size: 1000 })).id : await upload(t, pdfBytes(1000), notebookId);
    if (notebookId !== "stale" && notebookId !== "pending") expect((await post(t, { action: "complete", id: ids[notebookId] })).status).toBe(200);
  }
  // Each create kicked a sweep too; with no notebooks yet and the stale upload made last, none matched.
  await Promise.all(t.pending);
  t.setNow(now);
  notebooks(t, [["live", 0], ["gone", 1], ["fresh", 0], ["pending", 0]]);
  const keys = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([k, id]) => [k, (await row(t, id))!.key])));
  r2.calls.length = 0;
  const call = <T,>(op: string, args?: unknown) => t.op<T>("files", op, args);
  expect(await sweepPdfs(r2 as unknown as R2Bucket, call)).toBe(3);
  const left = t.room.sql.exec<{ notebook_id: string }>("select notebook_id from notebook_pdfs order by notebook_id").toArray();
  expect(left.map(r => r.notebook_id)).toEqual(["fresh", "live", "pending"]);
  expect(r2.calls.filter(c => c.startsWith("abort"))).toEqual([`abort ${keys.stale}`]);
  expect(r2.calls.filter(c => c.startsWith("delete")).sort()).toEqual([keys.gone, keys.stale, keys.unsynced].map(k => `delete ${k}`).sort());
  expect([...r2.objects.keys()].sort()).toEqual([keys.fresh, keys.live].sort());
  expect(await sweepPdfs(r2 as unknown as R2Bucket, call)).toBe(0);
});

it("keeps a deleted notebook's PDF for the 30 days Recently deleted can restore it", async () => {
  const { t, r2 } = setup();
  const store = new SyncStore(t.room.sql, t.room.transaction);
  const now = Date.now();
  const recent = await upload(t, pdfBytes(1000), "recent");
  await post(t, { action: "complete", id: recent });
  const old = await upload(t, pdfBytes(1000), "old");
  await post(t, { action: "complete", id: old });
  const stamp = (ms: number) => `${String(ms).padStart(13, "0")}-0000-ipad`;
  store.sync({ since: 0, events: [], changes: [
    { id: "recent", kind: "notebook", notebookId: "recent", parentId: "", data: {}, hlc: stamp(now - 29 * 86_400_000), deleted: 1 },
    { id: "old", kind: "notebook", notebookId: "old", parentId: "", data: {}, hlc: stamp(now - 31 * 86_400_000), deleted: 1 },
  ] });
  t.setNow(now);
  const call = <T,>(op: string, args?: unknown) => t.op<T>("files", op, args);
  expect(await sweepPdfs(r2 as unknown as R2Bucket, call)).toBe(1);
  expect(await row(t, recent)).not.toBeNull();
  expect(await row(t, old)).toBeNull();
  // Restored: live again, and kept whatever its age.
  store.sync({ since: 0, events: [], changes: [{ id: "recent", kind: "notebook", notebookId: "recent", parentId: "", data: {}, hlc: stamp(now), deleted: 0 }] });
  t.setNow(now + 40 * 86_400_000);
  expect(await sweepPdfs(r2 as unknown as R2Bucket, call)).toBe(0);
  expect(await row(t, recent)).not.toBeNull();
});

it("trusts missing notebooks only once the room has notebooks", async () => {
  const { t } = setup();
  new SyncStore(t.room.sql, t.room.transaction);
  t.setNow(Date.now() - 40 * 86_400_000);
  const id = await upload(t, pdfBytes(1000), "old");
  await post(t, { action: "complete", id });
  t.setNow(Date.now());
  expect(await t.op("files", "unreachable", { limit: 20 })).toEqual([]);
  notebooks(t, [["other", 0]]);
  expect((await t.op<StoredPdf[]>("files", "unreachable", { limit: 20 })).map(r => r.id)).toEqual([id]);
});

it("sweeps after the response when the library asks", async () => {
  const { t, r2 } = setup();
  new SyncStore(t.room.sql, t.room.transaction);
  const id = await upload(t, pdfBytes(1000), "book");
  await post(t, { action: "complete", id });
  notebooks(t, [["book", 1]]);
  t.pending.length = 0;
  expect(await (await post(t, { action: "sweep" })).json()).toEqual({ sweeping: true });
  expect(t.pending).toHaveLength(1);
  await Promise.all(t.pending);
  expect(await row(t, id)).toBeNull();
  expect(r2.objects.size).toBe(0);
});

it("imports finished PDFs from Postgres with a server token", async () => {
  const { t, r2 } = setup();
  const key = await pdfKey("pclk", "11111111-1111-4111-8111-111111111111");
  const rows = [{ id: "11111111-1111-4111-8111-111111111111", notebookId: "book", key, name: "A.pdf", size: 1000, pageCount: 2, sha256: "b".repeat(64), createdAt: "2026-10-01T00:00:00.000Z" }];
  const call = (auth?: string) => t.fetch("/api/pdfs/import", { method: "POST", headers: auth ? { authorization: auth } : {}, body: JSON.stringify({ rows }) });
  expect((await call()).status).toBe(401);
  // A session cookie is not a server token.
  expect((await t.fetch("/api/pdfs/import", { method: "POST", as: "session", body: JSON.stringify({ rows }) })).status).toBe(401);
  const token = await makeToken({ login: "pclk", exp: Date.now() + 60_000 }, t.env.SYNC_SECRET);
  expect(await (await call(`Session ${token}`)).json()).toEqual({ imported: 1, ready: 1 });
  expect(await (await call(`Session ${token}`)).json()).toEqual({ imported: 1, ready: 1 });
  expect(await row(t, rows[0].id)).toMatchObject({ ready: true, key, createdAt: rows[0].createdAt });
  await r2.put(key, pdfBytes(1000));
  const { url } = await (await t.fetch(`/api/pdfs?id=${rows[0].id}`, { as: "session" })).json<{ url: string }>();
  expect((await t.fetch(url)).status).toBe(200);
});

describe("complete, abort and sweep can't act on one PDF at once (PS-066)", () => {
  /** Holds the next call to `name` until released. */
  function gate(r2: ReturnType<typeof fakeR2>, name: "head" | "abortUpload") {
    let release!: () => void, entered!: () => void;
    const open = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { entered = r; });
    if (name === "head") {
      const head = r2.head.bind(r2);
      let once = true;
      r2.head = async (key: string) => { if (once) { once = false; entered(); await open; } return head(key); };
    } else {
      const resume = r2.resumeMultipartUpload.bind(r2);
      r2.resumeMultipartUpload = (key: string, id: string) => {
        const u = resume(key, id) as R2MultipartUpload;
        return { ...u, abort: async () => { entered(); await open; return u.abort(); } };
      };
    }
    return { release, reached };
  }
  const state = (t: TestRoom, id: string) => t.room.sql.exec<{ ready: number }>("select ready from notebook_pdfs where id = ?", id).toArray()[0]?.ready;

  it("an abort under way wins: the complete is refused and nothing is left", async () => {
    const { t, r2 } = setup();
    const id = await upload(t, pdfBytes(1000));
    const g = gate(r2, "abortUpload");
    const aborting = post(t, { action: "abort", id });
    await g.reached;
    expect(state(t, id)).toBe(3);
    expect((await post(t, { action: "complete", id })).status).toBe(409);
    g.release();
    expect((await aborting).status).toBe(200);
    expect(await row(t, id)).toBeNull();
    expect(r2.objects.size).toBe(0);
  });

  it("a complete under way wins: the abort is refused without deleting, and the PDF is readable", async () => {
    const { t, r2 } = setup();
    const id = await upload(t, pdfBytes(1000));
    const g = gate(r2, "head");
    const completing = post(t, { action: "complete", id });
    await g.reached;
    expect(state(t, id)).toBe(2);
    r2.calls.length = 0;
    expect((await post(t, { action: "abort", id })).status).toBe(409);
    expect(r2.calls.filter((c) => c.startsWith("delete"))).toEqual([]);
    g.release();
    expect((await completing).status).toBe(200);
    expect((await row(t, id))?.ready).toBe(true);
    const got = await t.fetch(`/api/pdfs?id=${id}`, { as: "session" });
    expect(got.status).toBe(200);
    expect(r2.objects.size).toBe(1);
  });

  it("an incomplete upload goes back to pending, so it can still be finished or aborted", async () => {
    const { t } = setup();
    const { id, urls } = await create(t, { size: PDF_PART_BYTES + 100 });
    const bytes = pdfBytes(PDF_PART_BYTES + 100);
    expect((await t.fetch(urls[0], { method: "PUT", body: bytes.slice(0, PDF_PART_BYTES) })).status).toBe(200);
    expect((await post(t, { action: "complete", id })).status).toBe(400);
    expect(state(t, id)).toBe(0);
    expect((await t.fetch(urls[1], { method: "PUT", body: bytes.slice(PDF_PART_BYTES) })).status).toBe(200);
    expect((await post(t, { action: "complete", id })).status).toBe(200);

    const other = await create(t, { size: PDF_PART_BYTES + 100 });
    expect((await post(t, { action: "complete", id: other.id })).status).toBe(400);
    expect((await post(t, { action: "abort", id: other.id })).status).toBe(200);
  });

  it("a sweep claims what it deletes first, so a complete meanwhile is refused; and it leaves a complete under way alone", async () => {
    const { t, r2 } = setup();
    new SyncStore(t.room.sql, t.room.transaction);
    const now = Date.now();
    t.setNow(now - 2 * 86_400_000);
    const stale = await upload(t, pdfBytes(1000), "stale");
    const busy = await upload(t, pdfBytes(1000), "busy");
    t.setNow(now);
    await Promise.all(t.pending);
    const g = gate(r2, "head");
    const completing = post(t, { action: "complete", id: busy });
    await g.reached;
    const sweep = sweepPdfs(r2 as unknown as R2Bucket, (op, args) => t.op("files", op, args));
    // Old enough to be swept, but under way: the sweep took only the other one.
    await vi.waitFor(() => expect(state(t, stale)).toBeUndefined());
    expect((await post(t, { action: "complete", id: stale })).status).toBe(404);
    g.release();
    expect(await sweep).toBe(1); // only the stale one
    expect((await completing).status).toBe(200);
    expect((await row(t, busy))?.ready).toBe(true);
  });
});
