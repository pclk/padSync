// Guest mode: every screen that needs a signed-in account (Settings → Models, Performance and
// Bridge, the chat, a course's Sources and Study pages, the Study tab) opens without one, to look
// around or try the app. It lives entirely in this browser:
// - notebooks go to their own local database ("padsync-guest"), so nothing made as a guest can
//   ever sync into an account later, and the account's own local copy is left alone;
// - nothing syncs, and padSync's own /api/ calls are answered here (installGuestApi): preferences
//   are kept in this browser, lists come back empty, and anything that needs the server or the
//   Mac (asking the AI, Update sources, device tokens) says it needs an account.
// The server is never asked for an account's data: without a session it refuses as before.
// `?guest=1` on any page turns it on, `?guest=0` (or Leave guest mode in Settings) off.

export const GUEST_KEY = "padsync.guest";
const PREFS_KEY = "padsync.guest.prefs";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Reads `?guest=1` / `?guest=0` once, before anything opens the database. */
function fromUrl() {
  if (typeof location === "undefined") return;
  const v = new URLSearchParams(location.search).get("guest");
  if (v === "1") storage()?.setItem(GUEST_KEY, "1");
  if (v === "0") storage()?.removeItem(GUEST_KEY);
}
fromUrl();

export const isGuest = () => storage()?.getItem(GUEST_KEY) === "1";

/** Turns guest mode on or off and reloads, so the other local database opens. */
export function setGuest(on: boolean, next = "/settings") {
  if (on) storage()?.setItem(GUEST_KEY, "1");
  else storage()?.removeItem(GUEST_KEY);
  location.assign(next);
}

export const GUEST_REFUSAL = "Guest mode: this needs a signed-in account. Sign in from Settings to use it.";

type Answer = { status?: number; body: unknown };

function prefs(): Record<string, unknown> {
  try {
    return JSON.parse(storage()?.getItem(PREFS_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

/** The local answer to a request to padSync's API in guest mode. */
export async function guestAnswer(method: string, path: string, body: unknown): Promise<Answer> {
  const refuse: Answer = { status: 403, body: { error: GUEST_REFUSAL } };
  const read = method === "GET" || method === "HEAD";
  if (path === "/api/status") return { body: { db: true, auth: true, authed: true, guest: true, login: "guest", allowed: "", canvas: { configured: false, expiresAt: null } } };
  if (path === "/api/prefs") {
    const p = prefs();
    if (read) return { body: { prefs: p, updatedAt: {} } };
    const { key, value } = (body ?? {}) as { key?: string; value?: unknown };
    if (typeof key !== "string") return { status: 400, body: { error: "key is required" } };
    if (value === null || value === undefined) delete p[key];
    else p[key] = value;
    storage()?.setItem(PREFS_KEY, JSON.stringify(p));
    return { body: { ok: true } };
  }
  if (path === "/api/chat/catalog") return { body: { accounts: null, updatedAt: null } };
  if (path === "/api/chat/pricing") return { body: { prices: null } };
  if (path === "/api/chat/threads" && read) return { body: { threads: [], bridgeSeenAt: null } };
  if (path === "/api/jobs" && read) return { body: { jobs: [] } };
  if (path === "/api/tokens" && read) return { body: { tokens: [] } };
  if (path === "/api/sync-config" && read) return { body: { admin: false } };
  if (path === "/api/canvas/status") return { body: { configured: false } };
  if (path === "/api/lectern") return { body: {} };
  // Nothing syncs: sync sees what it sees signed out, and stops asking.
  if (path === "/api/sync" || path === "/api/sync/ticket") return { status: 401, body: { error: "guest mode" } };
  return refuse;
}

let installed = false;

/** In guest mode, answers this page's own /api/ requests locally; everything else goes out as usual. */
export function installGuestApi() {
  if (installed || !isGuest() || typeof window === "undefined") return;
  installed = true;
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return real(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body: unknown = null;
    try {
      body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    } catch {}
    const a = await guestAnswer(method, url.pathname, body);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  };
}
