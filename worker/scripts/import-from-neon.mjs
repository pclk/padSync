// One-time copy of the notebooks from Postgres into the sync room, keeping every row's seq so each
// device's cursor stays valid, then a check that both hold the same rows.
//   DATABASE_URL=… node worker/scripts/import-from-neon.mjs https://sync.siew.dev <secret.json>
// <secret.json> holds {"SYNC_SECRET": "…"}. Safe to run again: a row already in the room with the
// same or a newer hlc is left alone.
import { neon } from "@neondatabase/serverless";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const [base, secretFile] = process.argv.slice(2);
const db = process.env.DATABASE_URL;
if (!base || !secretFile || !db) throw new Error("usage: DATABASE_URL=… node import-from-neon.mjs <worker url> <secret.json>");
const secret = JSON.parse(readFileSync(secretFile, "utf8")).SYNC_SECRET;
const login = process.env.ALLOWED_GITHUB_LOGIN ?? "pclk";

function serverToken() {
  const payload = Buffer.from(JSON.stringify({ login, exp: Date.now() + 120_000 })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

async function call(path, body) {
  const res = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Session ${serverToken()}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

// Neon's HTTP driver, over 443: some networks block Postgres's own port.
const sql = neon(db);
const PAGE = 2000;

/** Every row of `select <columns> from <table>`, in pages keyed on `key` (text cast, so seq and id both work). */
async function* pages(columns, table, key, numeric) {
  let after = numeric ? -1 : "";
  for (;;) {
    const rows = await sql.query(`select ${columns} as v, ${key} as k from ${table} where ${key}${numeric ? "" : ' collate "C"'} > $1 order by ${key}${numeric ? "" : ' collate "C"'} limit ${PAGE}`, [after]);
    for (const r of rows) yield r.v;
    if (rows.length < PAGE) return;
    after = rows[rows.length - 1].k;
  }
}

const MAX_ROWS = 4000, MAX_BYTES = 4_000_000;
async function send(kind, source, extra = () => ({})) {
  let batch = [], bytes = 0, total = 0, written = 0;
  const flush = async (last) => {
    if (!batch.length && !last) return;
    const out = await call("/admin/import", { rows: kind === "rows" ? batch : [], events: kind === "events" ? batch : [], ...(last ? extra() : {}) });
    total += batch.length; written += out.written;
    process.stdout.write(`\r${kind}: ${total} sent, ${written} written, head ${out.head}   `);
    batch = []; bytes = 0;
  };
  for await (const row of source) {
    batch.push(row); bytes += JSON.stringify(row.data).length + 200;
    if (batch.length >= MAX_ROWS || bytes >= MAX_BYTES) await flush(false);
  }
  await flush(true);
  process.stdout.write("\n");
  return total;
}

// New writes start a little above Postgres's head, so a row written there just before the switch
// can still be copied in with its own seq without meeting one the room already handed out.
const pgHead = Number((await sql.query("select last_value from entity_seq"))[0].last_value);
const head = pgHead + 1000;
console.log(`Postgres entity_seq is at ${pgHead}; the room continues from ${head}`);
await send("rows", pages(`json_build_object('id', id, 'kind', kind, 'notebookId', notebook_id, 'parentId', parent_id,
  'data', data, 'hlc', hlc, 'deleted', case when deleted then 1 else 0 end, 'seq', seq)`, "entities", "seq", true), () => ({ head }));
await send("events", pages(`json_build_object('id', id, 'notebookId', notebook_id, 'sectionId', section_id, 'type', type,
  't', t, 'device', device, 'data', data)`, "events", "id", false));

// The room's digest is over "id hlc seq" lines in id order; Postgres must give the same.
const hash = createHash("sha256");
let count = 0;
for await (const line of pages(`id || ' ' || hlc || ' ' || seq`, "entities", "id", false)) { hash.update((count ? "\n" : "") + line); count++; }
const events = Number((await sql.query("select count(*) as n from events"))[0].n);
const room = await call("/admin/verify");
const expected = { entities: count, events, digest: hash.digest("hex") };
console.log("Postgres:", expected);
console.log("Room:    ", room);
const same = room.entities === expected.entities && room.events === expected.events && room.digest === expected.digest && room.head >= pgHead;
console.log(same ? "MATCH: the room holds exactly what Postgres does." : "MISMATCH");
process.exitCode = same ? 0 : 1;
