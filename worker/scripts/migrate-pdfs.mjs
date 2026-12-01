// One-time copy of the notebook PDFs from Neon's object storage into R2, and of their notebook_pdfs
// rows from Postgres into the sync room, then a check that every object in R2 has the size and
// SHA-256 its row records.
//   DATABASE_URL=… AWS_ENDPOINT_URL_S3=… AWS_REGION=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… PDF_STORAGE_BUCKET=… \
//   R2_ENDPOINT=https://<account id>.r2.cloudflarestorage.com R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… [R2_BUCKET=padsync-files] \
//   node worker/scripts/migrate-pdfs.mjs <worker url> <secret.json>
// The AWS_* and PDF_STORAGE_BUCKET variables are the Next app's (src/server/pdf-storage.ts). The R2_*
// ones are an R2 API token with write access to the bucket (dashboard → R2 → Manage API tokens):
// objects go in through R2's S3 API, key for key, so nothing large passes through the Worker. The
// rows go to POST /api/pdfs/import with a server token; <secret.json> holds {"SYNC_SECRET": "…"}.
// Only finished uploads move; a pending one would be swept anyway. Safe to run again: an object
// already in R2 with the right size and hash is not copied twice, and rows are upserted.
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { neon } from "@neondatabase/serverless";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const [base, secretFile] = process.argv.slice(2);
const env = process.env;
// Without R2_* credentials the objects go through the Worker (PUT /admin/object, its FILES binding).
const viaWorker = !env.R2_ENDPOINT;
const required = ["DATABASE_URL", "AWS_ENDPOINT_URL_S3", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "PDF_STORAGE_BUCKET", ...(viaWorker ? [] : ["R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"])];
const missing = required.filter(k => !env[k]);
if (!base || !secretFile || missing.length) throw new Error(`usage: ${required.map(k => `${k}=…`).join(" ")} node migrate-pdfs.mjs <worker url> <secret.json>${missing.length ? `\nmissing: ${missing.join(", ")}` : ""}`);
const secret = JSON.parse(readFileSync(secretFile, "utf8")).SYNC_SECRET;
const login = (env.ALLOWED_GITHUB_LOGIN ?? "pclk").toLowerCase();

const s3opts = { forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" };
const from = { bucket: env.PDF_STORAGE_BUCKET, s3: new S3Client({ endpoint: env.AWS_ENDPOINT_URL_S3, region: env.AWS_REGION, credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }, ...s3opts }) };
const to = viaWorker ? null : { bucket: env.R2_BUCKET ?? "padsync-files", s3: new S3Client({ endpoint: env.R2_ENDPOINT, region: "auto", credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }, ...s3opts }) };

function serverToken() {
  const payload = Buffer.from(JSON.stringify({ login, exp: Date.now() + 120_000 })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

async function call(path, body) {
  const res = await fetch(base + path, { method: "POST", headers: { authorization: `Session ${serverToken()}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

/** R2, through the Worker or its S3 API. */
const r2 = {
  async head(key) {
    if (!viaWorker) { const h = await head(to, key); return h && { size: h.ContentLength, sha256: h.Metadata?.sha256 }; }
    const res = await fetch(`${base}/admin/object?key=${encodeURIComponent(key)}`, { method: "HEAD", headers: { authorization: `Session ${serverToken()}` } });
    return res.ok ? { size: Number(res.headers.get("content-length")), sha256: res.headers.get("x-sha256") } : null;
  },
  async read(key) {
    if (!viaWorker) return read(to, key);
    const res = await fetch(`${base}/admin/object?key=${encodeURIComponent(key)}`, { headers: { authorization: `Session ${serverToken()}` } });
    if (!res.ok) throw new Error(`R2 read answered ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  },
  async put(key, bytes, sha) {
    if (!viaWorker) return to.s3.send(new PutObjectCommand({ Bucket: to.bucket, Key: key, Body: bytes, ContentType: "application/pdf", Metadata: { sha256: sha } }));
    const res = await fetch(`${base}/admin/object?key=${encodeURIComponent(key)}`, { method: "PUT", headers: { authorization: `Session ${serverToken()}`, "x-sha256": sha }, body: bytes });
    if (!res.ok) throw new Error(`R2 write answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  },
};

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
async function read({ s3, bucket }, key) {
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return Buffer.from(await out.Body.transformToByteArray());
}
async function head({ s3, bucket }, key) {
  try { return await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })); }
  catch (e) { if (e?.$metadata?.httpStatusCode === 404 || e?.name === "NotFound") return null; throw e; }
}

const sql = neon(env.DATABASE_URL);
const rows = await sql.query(
  "select id, notebook_id, object_key, name, size, page_count, sha256, created_at from notebook_pdfs where owner = $1 and ready order by created_at", [login]);
console.log(`${rows.length} finished PDFs in Postgres for ${login}`);

const copied = [], failed = [];
let skipped = 0;
for (const [i, r] of rows.entries()) {
  const label = `${i + 1}/${rows.length} ${r.id} (${r.name}, ${r.size} bytes)`;
  try {
    const there = await r2.head(r.object_key);
    if (there?.size === Number(r.size) && there.sha256 === r.sha256) { skipped++; copied.push(r); continue; }
    const bytes = await read(from, r.object_key);
    if (bytes.length !== Number(r.size) || sha256(bytes) !== r.sha256) throw new Error(`source object is ${bytes.length} bytes, sha256 ${sha256(bytes)}; the row says ${r.size}, ${r.sha256}`);
    await r2.put(r.object_key, bytes, r.sha256);
    copied.push(r);
    console.log(`copied ${label}`);
  } catch (e) {
    failed.push(r.id);
    console.error(`FAILED ${label}: ${e.message}`);
  }
}
console.log(`objects: ${copied.length - skipped} copied, ${skipped} already in R2, ${failed.length} failed`);

// Rows only for objects that made it, so the room never offers a PDF R2 doesn't have.
for (let i = 0; i < copied.length; i += 200) {
  const out = await call("/api/pdfs/import", {
    rows: copied.slice(i, i + 200).map(r => ({
      id: r.id, notebookId: r.notebook_id, key: r.object_key, name: r.name, size: Number(r.size), pageCount: Number(r.page_count),
      sha256: r.sha256, createdAt: new Date(r.created_at).toISOString(),
    })),
  });
  console.log(`rows: ${Math.min(i + 200, copied.length)} sent, ${out.ready} ready in the room`);
}

// Check: every copied object, read back from R2.
let bad = 0;
for (const r of copied) {
  const bytes = await r2.read(r.object_key);
  if (bytes.length !== Number(r.size) || sha256(bytes) !== r.sha256) { bad++; console.error(`MISMATCH ${r.id}: R2 has ${bytes.length} bytes, sha256 ${sha256(bytes)}`); }
}
console.log(bad || failed.length ? `done with problems: ${failed.length} not copied, ${bad} mismatched` : `verified ${copied.length} PDFs in R2 (size and sha256)`);
process.exit(bad || failed.length ? 1 : 0);
