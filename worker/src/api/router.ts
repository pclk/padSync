import { equal, makeToken, sign } from "../auth";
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
// Built on first use: areas import helpers from this module, so AREAS isn't ready at load time.
let compiled: Compiled[] | undefined;
const routes = () => (compiled ??= AREAS.flatMap(area => (area.routes ?? []).map(route => ({ route, method: route.method, parts: route.path.split("/").filter(Boolean) }))));

function match(method: string, pathname: string): { route: Route; params: Record<string, string> } | "method" | null {
  const segs = pathname.split("/").filter(Boolean);
  let wrongMethod = false;
  for (const c of routes()) {
    if (c.parts.length !== segs.length) continue;
    const params: Record<string, string> = {};
    if (!c.parts.every((p, i) => (p.startsWith(":") ? ((params[p.slice(1)] = decodeURIComponent(segs[i])), true) : p === segs[i]))) continue;
    if (c.method === method || (method === "HEAD" && c.method === "GET")) return { route: c.route, params };
    wrongMethod = true;
  }
  return wrongMethod ? "method" : null;
}

export const allowedLogin = (env: Env) => (env.ALLOWED_GITHUB_LOGIN ?? "pclk").toLowerCase();
export const roomFor = (env: Env) => env.SYNC.get(env.SYNC.idFromName(allowedLogin(env)), { locationHint: "apac" });

/** The login a session cookie was issued to, or null. */
export async function sessionLogin(req: Request, env: Env): Promise<string | null> {
  if (!env.SESSION_SECRET) return null;
  const raw = cookie(req, SESSION_COOKIE);
  if (!raw) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig || !equal(sig, await sign(payload, env.SESSION_SECRET))) return null;
  try {
    const { login, exp } = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { login?: unknown; exp?: unknown };
    return typeof login === "string" && typeof exp === "number" && exp > Date.now() && login.toLowerCase() === allowedLogin(env) ? login : null;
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
  const found = match(req.method, url.pathname);
  if (found === null) return error(404, "not found");
  if (found === "method") return error(405, "method not allowed");
  const { route, params } = found;
  const room = roomFor(env);
  let caller: Caller | null = null;

  if (route.auth === "device") {
    const token = bearerToken(req.headers);
    const device = token && isWellFormedToken(token) ? await room.op("tokens", "verify", { hash: await hashToken(token) }) as DeviceToken | null : null;
    if (!device) return error(401, "invalid or revoked device token");
    caller = { kind: "device", login: allowedLogin(env), deviceId: device.id, deviceName: device.name };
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
