import { z } from "zod";
import { equal, sessionHeader, sign, tokenLogin } from "../auth";
import { error, json, type ApiContext, type Area, type Env, type RoomContext } from "./types";

// Notebook PDFs in R2 (port of src/app/api/pdfs/route.ts and src/server/pdf-storage.ts). The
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

export const pdfMetadata = z.object({
  notebookId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  name: z.string().min(1).max(255).refine(n => !/[\x00-\x1f]/.test(n)),
  size: z.number().int().min(5).max(MAX_PDF_BYTES),
  pageCount: z.number().int().min(1).max(2000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export interface StoredPdf {
  id: string; notebookId: string; key: string; name: string; size: number; pageCount: number;
  sha256: string; uploadId: string; ready: boolean; createdAt: string;
}
interface Row extends Record<string, string | number | null> {
  id: string; notebook_id: string; object_key: string; name: string; size: number; page_count: number;
  sha256: string; upload_id: string; ready: number; created_at: number;
}
const toPdf = (r: Row): StoredPdf => ({
  id: r.id, notebookId: r.notebook_id, key: r.object_key, name: r.name, size: r.size, pageCount: r.page_count,
  sha256: r.sha256, uploadId: r.upload_id, ready: !!r.ready, createdAt: new Date(r.created_at).toISOString(),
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
const signed = (what: string, exp: number, env: Env) => sign(`pdf:${what}:${exp}`, env.SESSION_SECRET!);
async function signedUrl(ctx: ApiContext, path: string, what: string, seconds: number) {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  const url = new URL(path, ctx.url.origin);
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", await signed(what, exp, ctx.env));
  return url.href;
}
async function validSignature(ctx: ApiContext, what: string) {
  const exp = Number(ctx.url.searchParams.get("exp")), sig = ctx.url.searchParams.get("sig") ?? "";
  return !!ctx.env.SESSION_SECRET && Number.isInteger(exp) && exp > Date.now() / 1000 && equal(sig, await signed(what, exp, ctx.env));
}

const hasBody = (o: R2Object): o is R2ObjectBody => "body" in o;
const unconfigured = () => error(503, "PDF storage is not configured. Use Local only or bind the FILES bucket.");
const storageFailed = () => error(502, "PDF storage request failed. Check storage configuration and retry.");

/** Removes PDFs nobody can reach from R2 and the room. Returns how many. Runs after a response. */
export async function sweepPdfs(bucket: R2Bucket, call: <T>(op: string, args?: unknown) => Promise<T>, limit = SWEEP_LIMIT) {
  const rows = await call<StoredPdf[]>("unreachable", { limit });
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
    create(room: RoomContext, a: Omit<StoredPdf, "ready" | "createdAt">) {
      room.sql.exec("insert into notebook_pdfs (id, notebook_id, object_key, name, size, page_count, sha256, upload_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        a.id, a.notebookId, a.key, a.name, a.size, a.pageCount, a.sha256, a.uploadId, room.now());
    },
    get(room: RoomContext, a: { id: string }) {
      const row = room.sql.exec<Row>("select * from notebook_pdfs where id = ?", a.id).toArray()[0];
      return row ? toPdf(row) : null;
    },
    /** Records an uploaded part, for `complete`; false when the upload is finished or gone. */
    part(room: RoomContext, a: { id: string; part: number; etag: string; size: number }) {
      if (!room.sql.exec("select 1 from notebook_pdfs where id = ? and ready = 0", a.id).toArray().length) return false;
      room.sql.exec("insert or replace into notebook_pdf_parts (pdf_id, part, etag, size) values (?, ?, ?, ?)", a.id, a.part, a.etag, a.size);
      return true;
    },
    parts(room: RoomContext, a: { id: string }) {
      return room.sql.exec<{ part: number; etag: string; size: number }>("select part, etag, size from notebook_pdf_parts where pdf_id = ? order by part", a.id).toArray();
    },
    ready(room: RoomContext, a: { id: string }) {
      room.transaction(() => {
        room.sql.exec("update notebook_pdfs set ready = 1 where id = ?", a.id);
        room.sql.exec("delete from notebook_pdf_parts where pdf_id = ?", a.id);
      });
    },
    /** Drops a pending upload's row; false if it finished meanwhile. */
    cancel(room: RoomContext, a: { id: string }) {
      return room.transaction(() => {
        room.sql.exec("delete from notebook_pdf_parts where pdf_id = ?", a.id);
        return room.sql.exec<{ id: string }>("delete from notebook_pdfs where id = ? and ready = 0 returning id", a.id).toArray().length > 0;
      });
    },
    /**
     * PDFs nobody can reach: uploads abandoned for a day, notebooks deleted, or a notebook that
     * never synced in 30 days. A room with no notebooks at all is new or not yet imported, not
     * proof that every notebook is gone, so then only abandoned uploads count.
     */
    unreachable(room: RoomContext, a: { limit: number }) {
      const now = room.now();
      return room.sql.exec<Row>(
        `select p.* from notebook_pdfs p where
           (p.ready = 0 and p.created_at < ?)
           or exists (select 1 from entities e where e.id = p.notebook_id and e.kind = 'notebook' and e.deleted = 1)
           or (p.created_at < ? and not exists (select 1 from entities e where e.id = p.notebook_id)
               and exists (select 1 from entities e where e.kind = 'notebook'))
         order by p.created_at limit ?`, now - DAY, now - 30 * DAY, a.limit).toArray().map(toPdf);
    },
    forget(room: RoomContext, a: { ids: string[] }) {
      room.transaction(() => {
        for (const id of a.ids) {
          room.sql.exec("delete from notebook_pdf_parts where pdf_id = ?", id);
          room.sql.exec("delete from notebook_pdfs where id = ?", id);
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
            const parsed = pdfMetadata.safeParse(body);
            if (!parsed.success) return error(400, "Invalid PDF metadata (maximum 100 MiB, 2000 pages)");
            sweepLater(ctx);
            const d = parsed.data, id = crypto.randomUUID(), key = await pdfKey(ctx.caller!.login, id);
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
          const parsed = z.object({ action: z.enum(["complete", "abort"]), id: z.uuid() }).safeParse(body);
          if (!parsed.success) return error(400, "Invalid PDF operation");
          const row = await ctx.room<StoredPdf | null>("files", "get", { id: parsed.data.id });
          if (!row) return error(404, "PDF not found");
          if (row.ready) return parsed.data.action === "complete" ? json({ ready: true }) : error(409, "PDF already finalized");
          if (parsed.data.action === "abort") {
            try { await bucket.resumeMultipartUpload(row.key, row.uploadId).abort(); } catch { /* completed or already aborted */ }
            await bucket.delete(row.key);
            await ctx.room("files", "cancel", { id: row.id });
            return json({ cancelled: true });
          }
          // A retry after R2 completed the upload can finish validation without completing again.
          let head = await bucket.head(row.key);
          if (!head) {
            const parts = await ctx.room<{ part: number; etag: string; size: number }[]>("files", "parts", { id: row.id });
            if (parts.length !== partCount(row.size) || parts.some((p, i) => p.part !== i + 1 || p.size !== partSize(row.size, i + 1))) return error(400, "Incomplete PDF upload");
            await bucket.resumeMultipartUpload(row.key, row.uploadId).complete(parts.map(p => ({ partNumber: p.part, etag: p.etag })));
            head = await bucket.head(row.key);
          }
          const start = await bucket.get(row.key, { range: { offset: 0, length: 5 } });
          if (head?.size !== row.size || !start || !pdfSignature(new Uint8Array(await start.arrayBuffer()))) return error(400, "Invalid PDF signature or size");
          await ctx.room("files", "ready", { id: row.id });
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
        if (!row || row.ready) return error(404, "PDF upload not found");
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
      // (Authorization: Session …, signed with SYNC_SECRET, as Vercel calls the sync server).
      method: "POST", path: "/api/pdfs/import", auth: "none",
      async handler(ctx) {
        const login = await tokenLogin(sessionHeader(ctx.req.headers.get("authorization")), "session", ctx.env.SYNC_SECRET, ctx.env.ALLOWED_GITHUB_LOGIN ?? "pclk");
        if (!login) return error(401, "unauthorized");
        const parsed = z.object({ rows: z.array(importRow).max(500) }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "rows must be up to 500 PDF records");
        const ready = await ctx.room<number>("files", "import", { rows: parsed.data.rows });
        return json({ imported: parsed.data.rows.length, ready });
      },
    },
  ],
};
