// Tokens this Worker signs: base64url(JSON).hmac-sha256, keyed by SYNC_SECRET (not the session
// secret, so none of them can mint sign-ins). Three kinds are accepted, never interchangeably:
// - a server token ({login, exp}), sent as `Authorization: Session …`: an admin script calling in
//   for the user (worker/scripts, the /admin/* paths);
// - a ticket ({ws, exp}): a device fetches one from /api/sync/ticket with its session cookie and
//   offers it as a WebSocket subprotocol when it opens its socket;
// - a bridge ticket ({bridge, exp}): the Mac bridge's, from /api/bridge/live. Its socket only hears
//   that a job was queued; it can't sync or read notebooks, like the bridge's device token.
// All three live for two minutes.

export type TokenKind = "session" | "ticket" | "bridge";
const FIELDS = { session: "login", ticket: "ws", bridge: "bridge" } as const;
export const TEST_ROOM_RE = /^test-[a-z0-9_-]{1,60}$/;
export type RoomEnv = { ALLOWED_GITHUB_LOGIN?: string; TEST_MULTI_ROOM?: string };
export const isTestMultiRoom = (env: RoomEnv) => env.TEST_MULTI_ROOM === "1";
export const allowedLogin = (env: RoomEnv) => (env.ALLOWED_GITHUB_LOGIN ?? "pclk").toLowerCase();
export const isAllowedRoom = (login: string, env: RoomEnv) => {
  const low = login.toLowerCase();
  return low === allowedLogin(env) || (isTestMultiRoom(env) && TEST_ROOM_RE.test(low));
};
export const isAdmin = (login: string | null | undefined, env?: RoomEnv) => {
  const low = login?.toLowerCase();
  return low === "pclk" || (!!low && !!env && isTestMultiRoom(env) && TEST_ROOM_RE.test(low));
};

const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string) {
  let k = keyCache.get(secret);
  if (!k) {
    k = crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    if (keyCache.size >= 8) keyCache.delete(keyCache.keys().next().value!);
    keyCache.set(secret, k);
  }
  return k;
}

export function base64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s: string) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

export async function sign(payload: string, secret: string) {
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload))));
}

export function equal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The login a token was issued to, or null when it is forged, expired, the wrong kind or not the
 * allowed user. */
export async function tokenLogin(token: string | null | undefined, kind: TokenKind, secret: string, allowed: string, now = Date.now(), testMultiRoom = false): Promise<string | null> {
  if (!token || !secret) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig || !equal(sig, await sign(payload, secret))) return null;
  try {
    const body = JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as Record<string, unknown>;
    // Exactly its own field, so no kind can pass as another.
    if (Object.entries(FIELDS).some(([k, f]) => k !== kind && body[f] !== undefined)) return null;
    const login = body[FIELDS[kind]];
    if (typeof login !== "string" || typeof body.exp !== "number" || body.exp <= now) return null;
    const low = login.toLowerCase();
    return low === allowed.toLowerCase() || (testMultiRoom && TEST_ROOM_RE.test(low)) ? low : null;
  } catch {
    return null;
  }
}

/** The native session a socket ticket names (account.ts /api/sync/ticket), once its signature checks. */
export async function ticketSession(token: string | null | undefined, secret: string): Promise<string | null> {
  if (!token || !secret) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig || !equal(sig, await sign(payload, secret))) return null;
  try {
    const sid = (JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as { sid?: unknown }).sid;
    return typeof sid === "string" && /^ns_[A-Za-z0-9_-]{1,40}$/.test(sid) ? sid : null;
  } catch {
    return null;
  }
}

export async function makeToken(body: Record<string, unknown>, secret: string) {
  const payload = base64url(enc.encode(JSON.stringify(body)));
  return `${payload}.${await sign(payload, secret)}`;
}

/** The subprotocol every padSync socket speaks; a browser also offers `ticket.<token>`. */
export const PROTOCOL = "padsync.v1";
export const TICKET_PREFIX = "ticket.";

export function offeredTicket(header: string | null) {
  return header?.split(",").map(s => s.trim()).find(s => s.startsWith(TICKET_PREFIX))?.slice(TICKET_PREFIX.length) ?? null;
}

export function sessionHeader(header: string | null) {
  const m = /^Session\s+(\S+)$/i.exec(header ?? "");
  return m ? m[1] : null;
}
