// Course events → Google Calendar (plan §4.1, docs/developer/10-courses-and-pipeline.md). The pipeline finds dated events
// in a course's admin sources (bridge/pipeline.ts); this keeps your calendar in step with them.
// It only ever lists, changes and deletes events it made itself: each carries the private
// extended properties padsyncCourse and padsyncKey. Your other events are never read.
//
// Sign-in is Google's desktop flow on this Mac (a loopback address and PKCE): you make an OAuth
// client of type "Desktop app" in Google Cloud, put its id and secret in bridge.json under
// "calendar", and run `node bridge/padsync-bridge.ts calendar`. The refresh token is kept in
// bridge.json (mode 600). Erasable TypeScript only (see lib.ts).

import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { CalendarEvent } from "./pipeline.ts";

export interface CalendarConfig {
  clientId: string;
  /** Google gives desktop clients a secret too; it isn't confidential, but the token call wants it. */
  clientSecret?: string;
  /** Default "primary": your main calendar. */
  calendarId?: string;
  /** For events with a time but no offset; default this Mac's. */
  timeZone?: string;
  /** Set by the sign-in. */
  refreshToken?: string;
}

const AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/calendar/v3";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";

type Fetch = typeof fetch;

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Signs in in the browser and returns the refresh token. `open` shows the URL (the `open` command). */
export async function signIn(cal: CalendarConfig, open: (url: string) => void, fetchImpl: Fetch = fetch, timeoutMs = 5 * 60_000): Promise<string> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No answer from the browser within 5 minutes.")), timeoutMs);
      server.on("request", (req, res) => {
        const u = new URL(req.url ?? "/", redirect);
        if (u.pathname !== "/" || u.searchParams.get("state") !== state) {
          res.writeHead(404).end();
          return;
        }
        const err = u.searchParams.get("error");
        const c = u.searchParams.get("code");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(c ? "padSync can update your calendar now. You can close this tab." : `Not signed in: ${err ?? "no code"}.`);
        clearTimeout(timer);
        if (c) resolve(c);
        else reject(new Error(`Google said: ${err ?? "no code"}`));
      });
      const q = new URLSearchParams({ client_id: cal.clientId, redirect_uri: redirect, response_type: "code", scope: SCOPE, code_challenge: challenge, code_challenge_method: "S256", state, access_type: "offline", prompt: "consent" });
      open(`${AUTH}?${q}`);
    });
    const res = await fetchImpl(TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cal.clientId, ...(cal.clientSecret ? { client_secret: cal.clientSecret } : {}), code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect }),
    });
    const body = (await res.json().catch(() => ({}))) as { refresh_token?: string; error_description?: string; error?: string };
    if (!res.ok || !body.refresh_token) throw new Error(`Google didn't give a token: ${body.error_description ?? body.error ?? res.status}`);
    return body.refresh_token;
  } finally {
    server.close();
  }
}

async function accessToken(cal: CalendarConfig, fetchImpl: Fetch) {
  const res = await fetchImpl(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cal.clientId, ...(cal.clientSecret ? { client_secret: cal.clientSecret } : {}), refresh_token: cal.refreshToken ?? "", grant_type: "refresh_token" }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!res.ok || !body.access_token) throw new Error(body.error === "invalid_grant" ? "the calendar sign-in expired: run `node bridge/padsync-bridge.ts calendar` again" : `couldn't sign in to Google (${body.error ?? res.status})`);
  return body.access_token;
}

interface GEvent {
  id?: string;
  summary?: string;
  location?: string;
  description?: string;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  extendedProperties?: { private?: Record<string, string> };
}

const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** What the event should look like in Google Calendar. */
export function googleEvent(course: string, e: CalendarEvent, timeZone: string): GEvent {
  const allDay = e.start.length === 10;
  // Google wants seconds (RFC 3339); a time without an offset is in the calendar's zone.
  const when = (v: string) => (allDay ? { date: v } : { dateTime: v.replace(/(T\d{2}:\d{2})(?=Z|[+-]|$)/, "$1:00"), ...(/(Z|[+-]\d{2}:\d{2})$/.test(v) ? {} : { timeZone }) });
  const end = e.end ?? (allDay ? nextDay(e.start) : new Date(Date.parse(e.start) + 3_600_000).toISOString());
  const body: GEvent = {
    summary: e.title,
    ...(e.location ? { location: e.location } : {}),
    description: `From ${course}'s course files (padSync). Changes here are replaced on the next update.`,
    start: when(e.start),
    end: when(end),
  };
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  return { ...body, extendedProperties: { private: { padsyncCourse: course, padsyncKey: e.key, padsyncHash: hash } } };
}

/**
 * Makes the calendar match `events` for this course: adds what's missing, changes what moved,
 * deletes the course's events that are no longer in its files. An empty list changes nothing
 * (more likely a failed read than a course with no events).
 */
export async function syncCalendar(cal: CalendarConfig, course: string, events: CalendarEvent[], fetchImpl: Fetch = fetch) {
  if (!cal.refreshToken) throw new Error("not signed in: run `node bridge/padsync-bridge.ts calendar`");
  const count = { created: 0, updated: 0, deleted: 0 };
  if (!events.length) return count;
  const token = await accessToken(cal, fetchImpl);
  const base = `${API}/calendars/${encodeURIComponent(cal.calendarId ?? "primary")}/events`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetchImpl(url, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok && !(method === "DELETE" && (res.status === 404 || res.status === 410))) {
      const err = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(`Google Calendar ${method}: ${err.error?.message ?? res.status}`);
    }
    return method === "DELETE" ? null : ((await res.json()) as { items?: GEvent[]; nextPageToken?: string });
  };
  const mine: GEvent[] = [];
  let page: string | undefined;
  do {
    const q = new URLSearchParams({ privateExtendedProperty: `padsyncCourse=${course}`, maxResults: "2500", ...(page ? { pageToken: page } : {}) });
    const r = (await call("GET", `${base}?${q}`))!;
    mine.push(...(r.items ?? []));
    page = r.nextPageToken;
  } while (page);
  const tz = cal.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const have = new Map(mine.map((g) => [g.extendedProperties?.private?.padsyncKey ?? "", g]));
  const want = new Set<string>();
  for (const e of events) {
    want.add(e.key);
    const body = googleEvent(course, e, tz);
    const old = have.get(e.key);
    if (!old?.id) {
      await call("POST", base, body);
      count.created++;
    } else if (old.extendedProperties?.private?.padsyncHash !== body.extendedProperties?.private?.padsyncHash) {
      await call("PUT", `${base}/${encodeURIComponent(old.id)}`, body);
      count.updated++;
    }
  }
  for (const g of mine) {
    const key = g.extendedProperties?.private?.padsyncKey ?? "";
    if (g.id && !want.has(key)) {
      await call("DELETE", `${base}/${encodeURIComponent(g.id)}`);
      count.deleted++;
    }
  }
  return count;
}
