// Copies the app's remaining Postgres tables into the sync room, one area at a time, keeping ids
// so device tokens, preferences and sync timing carry on unchanged. Postgres is the source until the
// cutover, so run it again right before switching: its rows overwrite the room's.
//   DATABASE_URL=… node worker/scripts/migrate-from-neon.mjs https://sync.siew.dev <secret.json> [area…]
// <secret.json> holds {"SYNC_SECRET": "…"}. Areas: tokens, account (and more as they're ported).
import { neon } from "@neondatabase/serverless";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const [base, secretFile, ...only] = process.argv.slice(2);
if (!base || !secretFile || !process.env.DATABASE_URL) throw new Error("usage: DATABASE_URL=… node migrate-from-neon.mjs <worker url> <secret.json> [area…]");
const secret = JSON.parse(readFileSync(secretFile, "utf8")).SYNC_SECRET;
const login = process.env.ALLOWED_GITHUB_LOGIN ?? "pclk";
const sql = neon(process.env.DATABASE_URL);

function serverToken() {
  const payload = Buffer.from(JSON.stringify({ login, exp: Date.now() + 120_000 })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}
async function op(area, name, args) {
  const res = await fetch(`${base}/admin/op`, { method: "POST", headers: { authorization: `Session ${serverToken()}`, "content-type": "application/json" }, body: JSON.stringify({ area, op: name, args }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${area}.${name} answered ${res.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}
const ms = v => (v == null ? null : new Date(v).getTime());
const text = v => (v == null ? null : typeof v === "string" ? v : JSON.stringify(v));

const AREAS = {
  async tokens() {
    const rows = await sql.query("select * from device_tokens order by created_at");
    const n = await op("tokens", "importRows", { rows: rows.map(r => ({ ...r, created_at: ms(r.created_at), last_used_at: ms(r.last_used_at), revoked_at: ms(r.revoked_at), catalog_at: ms(r.catalog_at), last_seen_info: text(r.last_seen_info), catalog: text(r.catalog) })) });
    console.log(`tokens: ${rows.length} in Postgres, ${n} in the room`);
  },
  async account() {
    const prefs = await sql.query("select login, key, value, updated_at from user_prefs");
    const [cfg] = await sql.query("select debounce_ms, visible_poll_ms, hidden_poll_ms, retry_base_ms from sync_config where id = 1");
    const out = await op("account", "importRows", {
      prefs: prefs.map(p => ({ login: p.login, key: p.key, value: text(p.value), updated_at: ms(p.updated_at) })),
      syncConfig: cfg ? { debounceMs: cfg.debounce_ms, visiblePollMs: cfg.visible_poll_ms, hiddenPollMs: cfg.hidden_poll_ms, retryBaseMs: cfg.retry_base_ms } : undefined,
    });
    console.log(`account: ${prefs.length} prefs in Postgres, ${out.prefs} in the room; sync timing`, out.syncConfig);
  },
};
for (const [name, run] of Object.entries(AREAS)) if (!only.length || only.includes(name)) await run();
