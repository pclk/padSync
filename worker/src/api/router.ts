import { allowedLogin, equal, isAdmin, isAllowedRoom, isTestMultiRoom, makeToken, sign, TEST_ROOM_RE } from "../auth";
export { allowedLogin };
import { AREAS } from "./areas";
import { bearerToken, hasBearerScheme, hashToken, isWellFormedToken, type DeviceToken } from "./tokens";
import { verifyNativeSession } from "./native-auth";
import { error, type ApiContext, type Caller, type Env, type Route } from "./types";

// padSync's HTTP API, once the Worker serves p.siew.dev (a port of the Next route handlers in
// src/app/api). Two kinds of caller, never interchangeable:
// - session: the GitHub-signed-in browser by the padsync_session cookie, or the native app by
//   `Authorization: Session-Token <token>` (native-auth.ts). Everything but /api/bridge/*.
// - device: the Mac bridge's bearer token. Only /api/bridge/*.
// Any other Authorization header never falls back to the cookie, and a native session sent with a
// cookie is refused: one request, one credential.

export const SESSION_COOKIE = "padsync_session";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

interface Compiled { route: Route; method: string; parts: string[] }
interface RouteIndex {
  /** Exact static paths (no `:param` segments): pathname → method → Route. */
  exact: Map<string, Map<string, Route>>;
  /** Parameterized paths grouped by segment count. */
  dynamic: Map<number, Compiled[]>;
}
// Built on first use: areas import helpers from this module, so AREAS isn't ready at load time.
let routeIndex: RouteIndex | undefined;
function getRouteIndex(): RouteIndex {
  if (routeIndex) return routeIndex;
  const exact = new Map<string, Map<string, Route>>();
  const dynamic = new Map<number, Compiled[]>();
  for (const area of AREAS) {
    for (const route of area.routes ?? []) {
      if (!route.path.includes(":")) {
        let byMethod = exact.get(route.path);
        if (!byMethod) { byMethod = new Map(); exact.set(route.path, byMethod); }
        byMethod.set(route.method, route);
      } else {
        const parts = route.path.split("/").filter(Boolean);
        let list = dynamic.get(parts.length);
        if (!list) { list = []; dynamic.set(parts.length, list); }
        list.push({ route, method: route.method, parts });
      }
    }
  }
  routeIndex = { exact, dynamic };
  return routeIndex;
}

const EMPTY_PARAMS: Record<string, string> = Object.freeze({});

function match(method: string, pathname: string): { route: Route; params: Record<string, string> } | "method" | null {
  const idx = getRouteIndex();
  const staticHit = idx.exact.get(pathname);
  if (staticHit) {
    const r = staticHit.get(method) ?? (method === "HEAD" ? staticHit.get("GET") : undefined);
    if (r) return { route: r, params: EMPTY_PARAMS };
  }
  const segs = pathname.split("/").filter(Boolean);
  const candidates = idx.dynamic.get(segs.length);
  let wrongMethod = !!staticHit;
  if (candidates) {
    for (const c of candidates) {
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        if (!c.parts[i].startsWith(":") && c.parts[i] !== segs[i]) { ok = false; break; }
      }
      if (!ok) continue;
      if (c.method === method || (method === "HEAD" && c.method === "GET")) {
        const params: Record<string, string> = {};
        for (let i = 0; i < segs.length; i++) {
          if (c.parts[i].startsWith(":")) params[c.parts[i].slice(1)] = decodeURIComponent(segs[i]);
        }
        return { route: c.route, params };
      }
      wrongMethod = true;
    }
  }
  return wrongMethod ? "method" : null;
}

export const roomForLogin = (env: Env, login: string) => env.SYNC.get(env.SYNC.idFromName(login.toLowerCase()), { locationHint: "apac" });
export const roomFor = (env: Env) => roomForLogin(env, allowedLogin(env));

const PDF_SIGNED_PATH_RE = /^\/api\/pdfs\/[^/]+\/(?:parts\/[^/]+|file)$/;

/** The login a session cookie was issued to, or null. */
export async function sessionLogin(req: Request, env: Env): Promise<string | null> {
  if (!env.SESSION_SECRET) return null;
  const raw = cookie(req, SESSION_COOKIE);
  if (!raw) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig || !equal(sig, await sign(payload, env.SESSION_SECRET))) return null;
  try {
    const { login, exp } = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { login?: unknown; exp?: unknown };
    return typeof login === "string" && typeof exp === "number" && exp > Date.now() && isAllowedRoom(login, env) ? login : null;
  } catch {
    return null;
  }
}

export function createSession(login: string, env: Env, days = 365) {
  return makeToken({ login, exp: Date.now() + days * 86_400_000 }, env.SESSION_SECRET!);
}

export function cookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export async function handleApi(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/api/__test/snapshot" || url.pathname === "/api/__test/restore") {
    if (!isTestMultiRoom(env)) return error(404, "not found");
    const want = url.pathname === "/api/__test/snapshot" ? "GET" : "POST";
    if (req.method !== want) return error(405, "method not allowed");
    if (req.headers.get("authorization") !== null) return error(403, "session cookie required");
    const origin = req.headers.get("origin");
    if (!SAFE_METHODS.has(req.method) && origin && origin !== url.origin) return error(403, "cross-origin request refused");
    const login = await sessionLogin(req, env);
    if (!login) return error(401, "unauthorized");
    if (!isAdmin(login, env)) return error(403, "Admin required");
    const target = url.pathname.slice("/api".length);
    const res = await roomForLogin(env, login).fetch(new Request(`https://room${target}`, {
      method: req.method,
      ...(req.method === "POST" ? { body: await req.text(), headers: { "content-type": "application/json" } } : {}),
    }));
    return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "Cache-Control": "no-store" } });
  }
  const found = match(req.method, url.pathname);
  if (found === null) return error(404, "not found");
  if (found === "method") return error(405, "method not allowed");
  const { route, params } = found;
  let roomLogin = allowedLogin(env);
  if (isTestMultiRoom(env)) {
    const cookieUser = await sessionLogin(req, env);
    const bridgeRoom = url.pathname.startsWith("/api/bridge/") ? req.headers.get("x-padsync-test-room")?.toLowerCase() : null;
    const pdfRoom = PDF_SIGNED_PATH_RE.test(url.pathname) ? url.searchParams.get("room")?.toLowerCase() : null;
    if (bridgeRoom && TEST_ROOM_RE.test(bridgeRoom)) roomLogin = bridgeRoom;
    else if (cookieUser) roomLogin = cookieUser.toLowerCase();
    else if (pdfRoom && TEST_ROOM_RE.test(pdfRoom)) roomLogin = pdfRoom;
  }
  const room = roomForLogin(env, roomLogin);
  let caller: Caller | null = null;

  if (route.auth === "device") {
    const token = bearerToken(req.headers);
    const device = token && isWellFormedToken(token) ? await room.op("tokens", "verify", { hash: await hashToken(token) }) as DeviceToken | null : null;
    if (!device) return error(401, "invalid or revoked device token");
    caller = { kind: "device", login: roomLogin, deviceId: device.id, deviceName: device.name };
  } else if (route.auth !== "none") {
    const authorization = req.headers.get("authorization");
    const native = /^Session-Token\s+(\S+)$/i.exec(authorization ?? "");
    if (hasBearerScheme(req.headers)) {
      if (route.auth === "session") return error(403, "device tokens cannot use this endpoint");
    } else if (native) {
      if (cookie(req, SESSION_COOKIE) !== null) return error(400, "send either a session token or a cookie, not both");
      const session = await verifyNativeSession({ room: (area, op, args) => room.op(area, op, args) as never }, native[1]);
      if (session) caller = { kind: "session", login: session.login, transport: "native", sessionId: session.sessionId, sessionExpiresAt: session.expiresAt };
      else if (route.auth === "session") return error(401, "session expired or signed out");
    } else if (authorization !== null) {
      if (route.auth === "session") return error(401, "unsupported authorization");
    } else {
      // CSRF: the cookie is SameSite=Lax; also refuse state changes from another origin.
      const origin = req.headers.get("origin");
      if (!SAFE_METHODS.has(req.method) && origin && origin !== url.origin) return error(403, "cross-origin request refused");
      const login = await sessionLogin(req, env);
      if (login) caller = { kind: "session", login, transport: "cookie" };
      else if (route.auth === "session") return error(401, "unauthorized");
    }
  }

  const ctx: ApiContext = {
    req, url, params, env, caller,
    room: (area, op, args) => room.op(area, op, args) as never,
    waitUntil: p => exec.waitUntil(p),
  };
  return route.handler(ctx);
}
