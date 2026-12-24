import { z } from "zod";
import { equal, isTestMultiRoom, sessionHeader, sign, TEST_ROOM_RE, tokenLogin } from "../auth";
import { error, json, type ApiContext, type Area, type Env, type RoomContext } from "./types";

// Notebook PDFs in R2 (formerly Vercel routes on S3-compatible storage). The
// contract is unchanged for the clients: POST {action: "create"} answers {id, urls}, one URL per
// part to PUT, and GET ?id= answers {sha256, size, url}. Those URLs were presigned S3 URLs; now
// they are this Worker's, signed the same way (an expiring HMAC in the query), so a client needs
// no cookie to use one (the iPad downloads with a plain URLSession). The object keys are the S3
// ones, so the migration copies objects key for key (worker/scripts/migrate-pdfs.mjs).
//
// R2 can't list an upload's parts, so the room records each part as it lands, and `complete`
// checks them before asking R2 to assemble the object.

/** Same limits as src/lib/pdf-meta.ts (tests/worker-api-files.test.ts keeps them equal). */
export const MAX_PDF_BYTES = 100 * 1024 * 1024;
export const PDF_PART_BYTES = 8 * 1024 * 1024;
const UPLOAD_URL_SECONDS = 3600;
const DOWNLOAD_URL_SECONDS = 300;
const DAY = 86_400_000;
const SWEEP_LIMIT = 20;
/** A delete that has held its claim this long stopped half way (a crash): the next sweep finishes it. */
const STUCK = 10 * 60_000;

export const pdfMetadata = z.object({
  notebookId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  name: z.string().min(1).max(255).refine(n => !/[\x00-\x1f]/.test(n)),
  size: z.number().int().min(5).max(MAX_PDF_BYTES),
  pageCount: z.number().int().min(1).max(2000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
/** A PDF first kept on one device only. When that device uploads it, it keeps this id, so the pages
 *  that name it stay as they are (rewriting them could beat an edit another device hasn't sent). */
const keptId = z.string().regex(/^local-[A-Za-z0-9_-]{1,94}$/);
// Scanned course PDFs share a copy by content, including when renamed or in two courses.
const sourceId = z.string().regex(/^source-[a-f0-9]{64}$/);
const createPdf = pdfMetadata.extend({ id: z.union([keptId, sourceId]).optional() })
  .refine(d => !d.id?.startsWith("source-") ||
    (d.id === `source-${d.sha256}` && d.size < 50_000_000 && /\.pdf$/i.test(d.name)));
const documentId = z.union([z.uuid(), keptId, sourceId]);

// A PDF's state, in `notebook_pdfs.ready`. Taking `completing` or `deleting` happens inside the
// room (one request at a time) before R2 is touched, so a complete and an abort (or a sweep) can
// never both act on one object: whoever takes it first wins, and the other is told so.
export const PDF_PENDING = 0, PDF_READY = 1, PDF_COMPLETING = 2, PDF_DELETING = 3;
export type PdfState = "pending" | "ready" | "completing" | "deleting";
const STATES: PdfState[] = ["pending", "ready", "completing", "deleting"];

export interface StoredPdf {
  id: string; notebookId: string; key: string; name: string; size: number; pageCount: number;
  sha256: string; uploadId: string; ready: boolean; state: PdfState; createdAt: string;
}
interface Row extends Record<string, string | number | null> {
  id: string; notebook_id: string; object_key: string; name: string; size: number; page_count: number;
  sha256: string; upload_id: string; ready: number; created_at: number; state_at: number;
}
const toPdf = (r: Row): StoredPdf => ({
  id: r.id, notebookId: r.notebook_id, key: r.object_key, name: r.name, size: r.size, pageCount: r.page_count,
  sha256: r.sha256, uploadId: r.upload_id, ready: r.ready === PDF_READY, state: STATES[r.ready] ?? "pending", createdAt: new Date(r.created_at).toISOString(),
});

const partCount = (size: number) => Math.ceil(size / PDF_PART_BYTES);
const partSize = (size: number, n: number) => Math.min(PDF_PART_BYTES, size - (n - 1) * PDF_PART_BYTES);
export const pdfSignature = (bytes: Uint8Array) => bytes.length >= 5 && [37, 80, 68, 70, 45].every((b, i) => bytes[i] === b);

/** The object key, as the S3 bucket had it: pdfs/<sha256(owner)>/<id>.pdf. */
export async function pdfKey(owner: string, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("Invalid document id");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(owner.toLowerCase()));
  return `pdfs/${[...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("")}/${id}.pdf`;
}

// Signed URLs. The payload starts "pdf:", which no session cookie payload (base64url) can.
const signed = (what: string, exp: number, env: Env, room?: string) => sign(room ? `pdf:${what}:${exp}:${room}` : `pdf:${what}:${exp}`, env.SESSION_SECRET!);
async function signedUrl(ctx: ApiContext, path: string, what: string, seconds: number) {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  const url = new URL(path, ctx.url.origin);
  const login = ctx.caller?.login.toLowerCase();
  const room = isTestMultiRoom(ctx.env) && login && TEST_ROOM_RE.test(login) ? login : undefined;
  if (room) url.searchParams.set("room", room);
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", await signed(what, exp, ctx.env, room));
  return url.href;
}
async function validSignature(ctx: ApiContext, what: string) {
  const exp = Number(ctx.url.searchParams.get("exp")), sig = ctx.url.searchParams.get("sig") ?? "";
  if (!ctx.env.SESSION_SECRET || !Number.isInteger(exp) || exp <= Date.now() / 1000) return false;
  const rawRoom = ctx.url.searchParams.get("room")?.toLowerCase();
  if (isTestMultiRoom(ctx.env) && rawRoom) {
    if (!TEST_ROOM_RE.test(rawRoom)) return false;
    return equal(sig, await signed(what, exp, ctx.env, rawRoom));
  }
  return equal(sig, await signed(what, exp, ctx.env));
}

const hasBody = (o: R2Object): o is R2ObjectBody => "body" in o;
const unconfigured = () => error(503, "PDF storage is not configured. Use Local only or bind the FILES bucket.");
const storageFailed = () => error(502, "PDF storage request failed. Check storage configuration and retry.");

/** Removes PDFs nobody can reach from R2 and the room. Returns how many. Runs after a response. */
export async function sweepPdfs(bucket: R2Bucket, call: <T>(op: string, args?: unknown) => Promise<T>, limit = SWEEP_LIMIT) {
  // Claimed (marked deleting) before anything is removed: a complete that comes in meanwhile is refused.
  const rows = await call<StoredPdf[]>("claimUnreachable", { limit });
  for (const row of rows) {
    if (!row.ready) {
      try { await bucket.resumeMultipartUpload(row.key, row.uploadId).abort(); } catch { /* already completed or gone */ }
    }
    await bucket.delete(row.key);
  }
  if (rows.length) await call("forget", { ids: rows.map(r => r.id) });
  return rows.length;
}
function sweepLater(ctx: ApiContext) {
  const bucket = ctx.env.FILES;
  if (bucket) ctx.waitUntil(sweepPdfs(bucket, (op, args) => ctx.room("files", op, args)).catch(e => console.warn("PDF sweep failed", e)));
}

type Taken = { status: "missing" | "conflict" | "ready" | "completing" | "deleting"; row?: StoredPdf };
/** Removes an upload `beginCancel` has claimed. */
async function discard(ctx: ApiContext, bucket: R2Bucket, row: StoredPdf) {
  try { await bucket.resumeMultipartUpload(row.key, row.uploadId).abort(); } catch { /* completed or already aborted */ }
  await bucket.delete(row.key);
  await ctx.room("files", "forget", { ids: [row.id] });
}

/** Which of these PDFs a notebook's pages are drawn on, counting notebooks Recently deleted can restore. */
function drawnOn(room: RoomContext, ids: string[]) {
  if (!ids.length) return new Set<string>();
  return new Set(room.sql.exec<{ id: string }>(
    `select distinct json_extract(s.data, '$.pdf.documentId') as id from entities s
       join entities n on n.id = s.notebook_id and n.kind = 'notebook'
     where s.kind = 'section' and json_extract(s.data, '$.pdf.documentId') in (${ids.map(() => "?").join(", ")})
       and (n.deleted = 0 or cast(substr(n.hlc, 1, 13) as integer) >= ?)`, ...ids, room.now() - 30 * DAY).toArray().map(r => r.id));
}

const importRow = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), notebookId: z.string(), key: z.string().min(1), name: z.string(),
  size: z.number().int(), pageCount: z.number().int(), sha256: z.string(), createdAt: z.string(),
});

export const files: Area = {
  name: "files",
  schema: [
    `create table if not exists notebook_pdfs (id text primary key, notebook_id text not null, object_key text not null unique,
       name text not null, size integer not null, page_count integer not null, sha256 text not null,
       upload_id text not null, ready integer not null default 0, created_at integer not null)`,
    `create table if not exists notebook_pdf_parts (pdf_id text not null, part integer not null, etag text not null,
       size integer not null, primary key (pdf_id, part))`,
  ],
  ops: {
    create(room: RoomContext, a: Omit<StoredPdf, "ready" | "state" | "createdAt">) {
      room.sql.exec("insert into notebook_pdfs (id, notebook_id, object_key, name, size, page_count, sha256, upload_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        a.id, a.notebookId, a.key, a.name, a.size, a.pageCount, a.sha256, a.uploadId, room.now());
    },
    get(room: RoomContext, a: { id: string }) {
      const row = room.sql.exec<Row>("select * from notebook_pdfs where id = ?", a.id).toArray()[0];
      return row ? toPdf(row) : null;
    },
    /** Records an uploaded part, for `complete`; false unless the upload is still pending. */
    part(room: RoomContext, a: { id: string; part: number; etag: string; size: number }) {
      if (!room.sql.exec("select 1 from notebook_pdfs where id = ? and ready = ?", a.id, PDF_PENDING).toArray().length) return false;
      room.sql.exec("insert or replace into notebook_pdf_parts (pdf_id, part, etag, size) values (?, ?, ?, ?)", a.id, a.part, a.etag, a.size);
      return true;
    },
    parts(room: RoomContext, a: { id: string }) {
      return room.sql.exec<{ part: number; etag: string; size: number }>("select part, etag, size from notebook_pdf_parts where pdf_id = ? order by part", a.id).toArray();
    },
    /** Takes a PDF for completing. A retry of a complete may take it again. */
    beginComplete(room: RoomContext, a: { id: string }) {
      return room.transaction(() => {
        const row = room.sql.exec<Row>("select * from notebook_pdfs where id = ?", a.id).toArray()[0];
        if (!row) return { status: "missing" as const };
        if (row.ready === PDF_READY) return { status: "ready" as const, row: toPdf(row) };
        if (row.ready === PDF_DELETING) return { status: "conflict" as const };
        room.sql.exec("update notebook_pdfs set ready = ?, state_at = ? where id = ?", PDF_COMPLETING, room.now(), a.id);
        return { status: "completing" as const, row: toPdf({ ...row, ready: PDF_COMPLETING }) };
      });
    },
    /** A complete that found the upload unfinished: back to accepting parts (or an abort). */
    endComplete(room: RoomContext, a: { id: string }) {
      room.sql.exec("update notebook_pdfs set ready = ? where id = ? and ready = ?", PDF_PENDING, a.id, PDF_COMPLETING);
    },
    /** Finished: only from completing. False if it wasn't (it was cancelled or swept meanwhile). */
    ready(room: RoomContext, a: { id: string }) {
      return room.transaction(() => {
        const done = room.sql.exec<{ id: string }>("update notebook_pdfs set ready = ? where id = ? and ready = ? returning id", PDF_READY, a.id, PDF_COMPLETING).toArray().length > 0;
        if (done) room.sql.exec("delete from notebook_pdf_parts where pdf_id = ?", a.id);
        return done;
      });
    },
    /** Takes a pending upload for deleting; a finished or completing one is refused. `pendingOnly`
     *  also refuses one something else is deleting, for a caller that will reuse the id at once. */
    beginCancel(room: RoomContext, a: { id: string; pendingOnly?: boolean }) {
      return room.transaction(() => {
        const row = room.sql.exec<Row>("select * from notebook_pdfs where id = ?", a.id).toArray()[0];
        if (!row) return { status: "missing" as const };
        if (row.ready === PDF_READY || row.ready === PDF_COMPLETING || (a.pendingOnly && row.ready !== PDF_PENDING)) return { status: "conflict" as const };
        room.sql.exec("update notebook_pdfs set ready = ?, state_at = ? where id = ?", PDF_DELETING, room.now(), a.id);
        return { status: "deleting" as const, row: toPdf({ ...row, ready: PDF_DELETING }) };
      });
    },
    /**
     * PDFs nobody can reach: uploads abandoned for a day, notebooks deleted over 30 days ago, or a
     * notebook that never synced in 30 days. A deleted notebook's PDF is kept for the 30 days the
     * iPad's Recently deleted can restore it (native app plan 6.7); its tombstone's hlc
     * starts with when it was deleted (ms). A room with no notebooks at all is new or not yet
     * imported, not proof that every notebook is gone, so then only abandoned uploads count.
     * A source copy belongs to all live courses with that fingerprint. Compute the set once
     * per sweep, and keep the originals of courses still in Recently deleted. A notebook can be
     * drawn on one too: `claimUnreachable` looks for that before it takes any.
     */
    unreachable(room: RoomContext, a: { limit: number }) {
      const now = room.now();
      return room.sql.exec<Row>(
        `select p.* from notebook_pdfs p where
           (p.ready = ${PDF_DELETING} and p.state_at < ?)
           or (p.ready = ${PDF_COMPLETING} and p.state_at < ?)
           or (p.ready = ${PDF_PENDING} and p.created_at < ?)
           or (p.ready in (${PDF_PENDING}, ${PDF_READY}) and exists (select 1 from entities e where e.id = p.notebook_id and e.kind = 'notebook' and e.deleted = 1
               and cast(substr(e.hlc, 1, 13) as integer) < ?))
           or (p.ready in (${PDF_PENDING}, ${PDF_READY}) and p.id not glob 'source-*' and p.created_at < ? and not exists (select 1 from entities e where e.id = p.notebook_id)
               and exists (select 1 from entities e where e.kind = 'notebook'))
           or (p.ready = ${PDF_READY} and p.id glob 'source-*' and p.created_at < ? and p.state_at < ?
               and p.sha256 not in (
                 select coalesce(json_extract(s.data, '$.fingerprint'), '') from entities s
                 join entities f on f.id = s.notebook_id and f.kind = 'folder'
                 where s.kind = 'source' and s.deleted = 0 and json_extract(s.data, '$.state') is not 'deleted'
                   and json_extract(f.data, '$.course.code') is not null
                   and (f.deleted = 0 or cast(substr(f.hlc, 1, 13) as integer) >= ?)
               ))
         order by p.created_at limit ?`, now - STUCK, now - DAY, now - DAY, now - 30 * DAY, now - 30 * DAY,
        now - 30 * DAY, now - 30 * DAY, now - 30 * DAY, a.limit).toArray().map(toPdf);
    },
    /** `unreachable`, each marked deleting in the same transaction, so nothing completes them meanwhile.
     *  Stuck deletes (a sweep or abort that stopped half way) are picked up again. */
    claimUnreachable(room: RoomContext, a: { limit: number }) {
      return room.transaction(() => {
        const found = files.ops!.unreachable(room, a) as StoredPdf[];
        // A course PDF outlives its course file while a notebook is drawn on it. Finding that out reads
        // every page, so one that is still used isn't looked at again for 30 days.
        const used = drawnOn(room, found.filter(r => r.ready && r.id.startsWith("source-")).map(r => r.id));
        for (const id of used) room.sql.exec("update notebook_pdfs set state_at = ? where id = ?", room.now(), id);
        const rows = found.filter(r => !used.has(r.id));
        for (const r of rows) room.sql.exec("update notebook_pdfs set ready = ?, state_at = ? where id = ?", PDF_DELETING, room.now(), r.id);
        // `ready` stays as it was (a finished PDF has no upload to abort); the state is now deleting.
        return rows.map((r) => ({ ...r, state: "deleting" as const }));
      });
    },
    /** Removes rows a delete has claimed; others (never claimed, or finished) are left. */
    forget(room: RoomContext, a: { ids: string[] }) {
      room.transaction(() => {
        for (const id of a.ids) {
          if (!room.sql.exec<{ id: string }>("delete from notebook_pdfs where id = ? and ready = ? returning id", id, PDF_DELETING).toArray().length) continue;
          room.sql.exec("delete from notebook_pdf_parts where pdf_id = ?", id);
        }
      });
    },
    /** Finished PDFs copied from Postgres (worker/scripts/migrate-pdfs.mjs). Idempotent. */
    import(room: RoomContext, a: { rows: z.infer<typeof importRow>[] }) {
      room.transaction(() => {
        for (const r of a.rows) {
          room.sql.exec(`insert into notebook_pdfs (id, notebook_id, object_key, name, size, page_count, sha256, upload_id, ready, created_at)
            values (?, ?, ?, ?, ?, ?, ?, '', 1, ?) on conflict (id) do update set notebook_id = excluded.notebook_id, object_key = excluded.object_key,
            name = excluded.name, size = excluded.size, page_count = excluded.page_count, sha256 = excluded.sha256, ready = 1, created_at = excluded.created_at`,
            r.id, r.notebookId, r.key, r.name, r.size, r.pageCount, r.sha256, Date.parse(r.createdAt));
        }
      });
      return room.sql.exec<{ n: number }>("select count(*) as n from notebook_pdfs where ready = 1").toArray()[0].n;
    },
  },
  routes: [
    {
      method: "GET", path: "/api/pdfs", auth: "session",
      async handler(ctx) {
        if (!ctx.env.FILES || !ctx.env.SESSION_SECRET) return unconfigured();
        sweepLater(ctx);
        const id = ctx.url.searchParams.get("id") ?? "";
        const row = /^[a-zA-Z0-9_-]{1,100}$/.test(id) ? await ctx.room<StoredPdf | null>("files", "get", { id }) : null;
        if (!row?.ready) return error(404, "PDF not found");
        return json({ sha256: row.sha256, size: row.size, url: await signedUrl(ctx, `/api/pdfs/${row.id}/file`, `get:${row.id}`, DOWNLOAD_URL_SECONDS) });
      },
    },
    {
      method: "POST", path: "/api/pdfs", auth: "session",
      async handler(ctx) {
        const bucket = ctx.env.FILES;
        if (!bucket || !ctx.env.SESSION_SECRET) return unconfigured();
        const body = await ctx.req.json().catch(() => null) as { action?: unknown } | null;
        try {
          // The library asks on open, so PDFs of notebooks deleted elsewhere do not linger.
          if (body?.action === "sweep") { sweepLater(ctx); return json({ sweeping: true }); }
          if (body?.action === "create") {
            const parsed = createPdf.safeParse(body);
            if (!parsed.success) return error(400, "Invalid PDF metadata (maximum 100 MiB, 2000 pages, course PDFs under 50 MB)");
            sweepLater(ctx);
            const d = parsed.data, id = d.id ?? crypto.randomUUID(), key = await pdfKey(ctx.caller!.login, id);
            if (d.id) {
              const stored = await ctx.room<StoredPdf | null>("files", "get", { id });
              if (stored?.ready) {
                return stored.sha256 === d.sha256 && stored.size === d.size ? json({ id, urls: [], ready: true }) : error(409, "A different PDF is stored under this id");
              }
              if (stored) {
                // An upload that stopped half way (the Mac slept or quit): start it again.
                const taken = await ctx.room<Taken>("files", "beginCancel", { id, pendingOnly: true });
                if (taken.status === "conflict") return error(409, "This PDF is still being stored. Try again shortly.");
                if (taken.row) await discard(ctx, bucket, taken.row);
              }
            }
            const upload = await bucket.createMultipartUpload(key, { httpMetadata: { contentType: "application/pdf" } });
            try {
              await ctx.room("files", "create", { id, notebookId: d.notebookId, key, name: d.name, size: d.size, pageCount: d.pageCount, sha256: d.sha256, uploadId: upload.uploadId });
            } catch (e) {
              await upload.abort();
              throw e;
            }
            const urls = await Promise.all(Array.from({ length: partCount(d.size) }, (_, i) =>
              signedUrl(ctx, `/api/pdfs/${id}/parts/${i + 1}`, `put:${id}:${i + 1}`, UPLOAD_URL_SECONDS)));
            return json({ id, urls });
          }
          const parsed = z.object({ action: z.enum(["complete", "abort"]), id: documentId }).safeParse(body);
          if (!parsed.success) return error(400, "Invalid PDF operation");
          if (parsed.data.action === "abort") {
            // Taken for deleting first: a complete already under way (or done) refuses it.
            const taken = await ctx.room<Taken>("files", "beginCancel", { id: parsed.data.id });
            if (taken.status === "missing") return error(404, "PDF not found");
            if (taken.status === "conflict") return error(409, "PDF already finalized");
            await discard(ctx, bucket, taken.row!);
            return json({ cancelled: true });
          }
          const taken = await ctx.room<Taken>("files", "beginComplete", { id: parsed.data.id });
          if (taken.status === "missing") return error(404, "PDF not found");
          if (taken.status === "ready") return json({ ready: true });
          if (taken.status === "conflict") return error(409, "PDF upload was cancelled");
          const row = taken.row!;
          // A retry after R2 completed the upload can finish validation without completing again.
          let head = await bucket.head(row.key);
          if (!head) {
            const parts = await ctx.room<{ part: number; etag: string; size: number }[]>("files", "parts", { id: row.id });
            if (parts.length !== partCount(row.size) || parts.some((p, i) => p.part !== i + 1 || p.size !== partSize(row.size, i + 1))) {
              // Back to pending: the missing parts can still come, or the upload be aborted.
              await ctx.room("files", "endComplete", { id: row.id });
              return error(400, "Incomplete PDF upload");
            }
            await bucket.resumeMultipartUpload(row.key, row.uploadId).complete(parts.map(p => ({ partNumber: p.part, etag: p.etag })));
            head = await bucket.head(row.key);
          }
          const start = await bucket.get(row.key, { range: { offset: 0, length: 5 } });
          if (head?.size !== row.size || !start || !pdfSignature(new Uint8Array(await start.arrayBuffer()))) return error(400, "Invalid PDF signature or size");
          if (!(await ctx.room<boolean>("files", "ready", { id: row.id }))) return error(409, "PDF upload was cancelled");
          return json({ ready: true });
        } catch (e) {
          console.warn("PDF storage request failed", e);
          return storageFailed();
        }
      },
    },
    {
      // One part of an upload, at a URL from `create` (the client PUTs each in turn).
      method: "PUT", path: "/api/pdfs/:id/parts/:n", auth: "none",
      async handler(ctx) {
        const bucket = ctx.env.FILES;
        if (!bucket) return unconfigured();
        const { id } = ctx.params, n = Number(ctx.params.n);
        if (!Number.isInteger(n) || n < 1 || !(await validSignature(ctx, `put:${id}:${n}`))) return error(403, "invalid or expired upload URL");
        const row = await ctx.room<StoredPdf | null>("files", "get", { id });
        if (!row || row.state !== "pending") return error(404, "PDF upload not found");
        if (n > partCount(row.size)) return error(400, "no such part");
        const expected = partSize(row.size, n), declared = ctx.req.headers.get("content-length");
        if (declared !== null && Number(declared) !== expected) return error(400, `part ${n} must be ${expected} bytes`);
        const bytes = await ctx.req.arrayBuffer();
        if (bytes.byteLength !== expected) return error(400, `part ${n} must be ${expected} bytes`);
        try {
          const part = await bucket.resumeMultipartUpload(row.key, row.uploadId).uploadPart(n, bytes);
          if (!(await ctx.room<boolean>("files", "part", { id, part: n, etag: part.etag, size: expected }))) return error(404, "PDF upload not found");
          return new Response(null, { status: 200, headers: { ETag: part.etag, "Cache-Control": "no-store" } });
        } catch (e) {
          console.warn("PDF part upload failed", e);
          return storageFailed();
        }
      },
    },
    {
      // A finished PDF, at a URL from GET /api/pdfs. Ranges and conditional requests come from R2.
      method: "GET", path: "/api/pdfs/:id/file", auth: "none",
      async handler(ctx) {
        const bucket = ctx.env.FILES;
        if (!bucket) return unconfigured();
        const { id } = ctx.params;
        if (!(await validSignature(ctx, `get:${id}`))) return error(403, "invalid or expired download URL");
        const row = await ctx.room<StoredPdf | null>("files", "get", { id });
        if (!row?.ready) return error(404, "PDF not found");
        const object = ctx.req.method === "HEAD" ? await bucket.head(row.key) : await bucket.get(row.key, { range: ctx.req.headers, onlyIf: ctx.req.headers });
        if (!object) return error(404, "PDF not found");
        const headers = new Headers({
          "Content-Type": "application/pdf", "Accept-Ranges": "bytes", ETag: object.httpEtag,
          // The bytes under an id never change; the URL itself expires.
          "Cache-Control": `private, max-age=${DOWNLOAD_URL_SECONDS}, immutable`,
        });
        if (ctx.req.method === "HEAD") return new Response(null, { headers: (headers.set("Content-Length", String(object.size)), headers) });
        // onlyIf failed (If-None-Match matched): R2 answers without a body.
        if (!hasBody(object)) return new Response(null, { status: 304, headers });
        const range = object.range as { offset?: number; length?: number; suffix?: number } | undefined;
        if (range && ctx.req.headers.has("range")) {
          const offset = range.suffix !== undefined ? object.size - range.suffix : range.offset ?? 0;
          const length = range.suffix ?? range.length ?? object.size - offset;
          headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
          headers.set("Content-Length", String(length));
          return new Response(object.body, { status: 206, headers });
        }
        headers.set("Content-Length", String(object.size));
        return new Response(object.body, { headers });
      },
    },
    {
      // Rows copied from Postgres by worker/scripts/migrate-pdfs.mjs, with a server token
      // (Authorization: Session …, signed with SYNC_SECRET, as for the /admin/* paths).
      method: "POST", path: "/api/pdfs/import", auth: "none",
      async handler(ctx) {
        const login = await tokenLogin(sessionHeader(ctx.req.headers.get("authorization")), "session", ctx.env.SYNC_SECRET, ctx.env.ALLOWED_GITHUB_LOGIN ?? "pclk", Date.now(), isTestMultiRoom(ctx.env));
        if (!login) return error(401, "unauthorized");
        const parsed = z.object({ rows: z.array(importRow).max(500) }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "rows must be up to 500 PDF records");
        const ready = await ctx.room<number>("files", "import", { rows: parsed.data.rows });
        return json({ imported: parsed.data.rows.length, ready });
      },
    },
  ],
};
