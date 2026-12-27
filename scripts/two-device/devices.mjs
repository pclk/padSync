// Two signed-in devices against a local Worker: a desktop "Mac" and a touch "iPad" running the web
// editor, which writes the same presence, chat and dialogue rows as the native app. See README.md.
import { chromium } from "playwright-core";
import crypto from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import { findChrome, syncFields } from "./lib.mjs";

export const BASE = process.env.BASE ?? "http://localhost:8787";
// Must match SESSION_SECRET in worker/.dev.vars.
const SECRET = process.env.SESSION_SECRET ?? "local-session-secret-for-testing-only";
const TEST_ROOM_RE = /^test-[a-z0-9_-]{1,60}$/;

/** Fast sync config for isolated E2E rooms (scenarios testing Saver/default timing opt out). */
export const FAST_SYNC_CONFIG = { debounceMs: 50, editSyncMs: 0, followMs: 33, liveInkMs: 33 };

const wsState = new WeakMap();
function trackWs(page) {
  const st = { open: false, frames: 0 };
  wsState.set(page, st);
  page.on("websocket", (ws) => {
    try {
      if (!new URL(ws.url()).pathname.endsWith("/ws")) return;
    } catch { return; }
    const cur = { open: true, frames: 0 };
    wsState.set(page, cur);
    ws.on("framereceived", () => { cur.frames++; });
    ws.on("close", () => { cur.open = false; });
  });
}

/** A Chromium to drive: $CHROME, else Playwright's own for this platform, else the newest one it has downloaded. */
export function chrome() {
  return findChrome({
    env: process.env, platform: process.platform, arch: process.arch, home: os.homedir(),
    builtIn: () => chromium.executablePath(), exists: existsSync, list: readdirSync,
  });
}

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** A padsync_session cookie as worker/src/api/router.ts signs it. */
export function sessionToken(login = process.env.PADSYNC_TEST_ROOM ?? "pclk") {
  const payload = b64url(JSON.stringify({ login, exp: Date.now() + 86_400_000 }));
  return `${payload}.${b64url(crypto.createHmac("sha256", SECRET).update(payload).digest())}`;
}

/** Generates a unique isolated room name matching worker/src/auth.ts TEST_ROOM_RE. */
export function makeRoomName(name = "run") {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 36) || "run";
  const rand = crypto.randomBytes(4).toString("hex");
  return `test-${slug}-${rand}`;
}

// One browser per suite. Each device gets a new cookie jar, IndexedDB and service worker.
export function browserServer({ headed = !!process.env.HEADED } = {}) {
  return chromium.launchServer({ executablePath: chrome(), headless: !headed, host: "127.0.0.1" });
}

function contextOptions(name) {
  const phone = name === "iphone";
  return name === "mac"
    ? { viewport: { width: 1512, height: 945 } }
    : {
        viewport: phone ? { width: 390, height: 844 } : { width: 1376, height: 1032 },
        hasTouch: true,
        userAgent: phone
          ? "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"
          : "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      };
}

async function openContexts(browser, names, { base = BASE, login } = {}) {
  const tok = sessionToken(login);
  const clients = await Promise.all(names.map(async (name) => {
    const ctx = await browser.newContext(contextOptions(name));
    await ctx.addCookies([{ name: "padsync_session", value: tok, url: base }]);
    const page = await ctx.newPage();
    trackWs(page);
    page.on("pageerror", (e) => console.error(`[${name}] page error: ${e.message}`));
    return { ctx, page };
  }));
  return clients;
}

async function group(names, opts = {}) {
  const browser = opts.browser
    ?? (process.env.PADSYNC_BROWSER_WS
      ? await chromium.connect(process.env.PADSYNC_BROWSER_WS)
      : await chromium.launch({ executablePath: chrome(), headless: !process.env.HEADED }));
  const ownsBrowser = !opts.browser;
  try {
    const clients = await openContexts(browser, names, opts);
    // For shared browser, close only disposes this group's contexts.
    const close = ownsBrowser
      ? () => browser.close()
      : () => Promise.all(clients.map((c) => c.ctx.close().catch(() => {})));
    return { clients, close };
  } catch (error) {
    if (ownsBrowser) await browser.close();
    throw error;
  }
}

export async function devices({ phone = false, withPhone = false } = {}) {
  const { clients: [mac, ipad, extra], close } = await group(["mac", phone ? "iphone" : "ipad", ...(withPhone ? ["iphone"] : [])]);
  return { mac, ipad, ...(extra ? { phone: extra } : {}), close };
}

async function one(name, opts) {
  const { clients, close } = await group([name], opts);
  return { ...clients[0], close };
}
/** `opts.base` is the Worker to sign in to. A script that starts its own passes it: BASE is read once, at import. */
export const mac = (opts) => one("mac", opts);
export const ipad = (opts) => one("ipad", opts);

/** A notebook's rows of one kind on a page, read by the [notebookId+kind] index (the handle closed each time). */
export const rows = (page, notebookId, kind) => page.evaluate(([nb, k]) => new Promise((ok, fail) => {
  const r = indexedDB.open("padsync");
  r.onerror = () => fail(r.error);
  r.onsuccess = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains("entities")) { db.close(); return ok([]); }
    const q = db.transaction("entities", "readonly").objectStore("entities").index("[notebookId+kind]").getAll([nb, k]);
    q.onsuccess = () => { db.close(); ok(q.result); };
    q.onerror = () => { db.close(); fail(q.error); };
  };
}), [notebookId, kind]);

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until the page's service worker has installed the build and controls the page. */
export async function offlineReady(page, ms = 60_000) {
  await page.waitForFunction(async () => (await navigator.serviceWorker.ready) && !!navigator.serviceWorker.controller, null, { timeout: ms });
}

/** Polls `check` until it returns something truthy; the value and how long it took, or null after `ms`. */
export async function until(check, ms = 10_000, pollMs = 25) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await check();
    if (v) return { value: v, ms: Date.now() - t0 };
    await wait(pollMs);
  }
  return null;
}

/** Waits until the page's sync WebSocket is open (and optionally has received its first reply). */
export const waitForWs = (page, ms = 10_000, { synced = true } = {}) =>
  until(() => {
    const st = wsState.get(page);
    return !!st && st.open && (!synced || st.frames >= 1);
  }, ms, 20);

/** Imports a file from the Library and returns the new notebook's id. */
export async function importFile(page, file, base = BASE) {
  await page.goto(base + "/", { waitUntil: "load" });
  // Wait for initial sync to finish (or the toolbar Import button to appear) so an empty-library
  // inline dropbox doesn't unmount mid-setInputFiles when synced notebooks arrive and move Import
  // behind its toolbar button.
  const input = page.locator("input[type=file]");
  const button = page.getByRole("button", { name: /^Import$/ });
  await until(async () => (await input.count()) || (await button.count()), 30_000);
  await until(async () => (await button.count()) > 0 || (await page.locator('[data-sync-view="synced"], [data-sync-view="local-only"]').count()) > 0, 10_000);
  if (!(await button.count())) await wait(200);
  if (!(await input.count()) && (await button.count())) await button.first().click();
  await input.first().waitFor({ state: "attached", timeout: 10_000 });
  await input.first().setInputFiles(file);
  await page.waitForURL(/\/notebook\?id=/, { timeout: 30_000 });
  return new URL(page.url()).searchParams.get("id");
}

/** Rests the pointer on the desktop notebook's left edge, where its drawing tools wait out of sight. */
export async function restOnLeftEdge(page) {
  await page.mouse.move(2, page.viewportSize().height / 2);
  await wait(400);
}

/** The index of the first section showing below the top bar. */
export const sectionOnScreen = (page) =>
  page.evaluate(() => [...document.querySelectorAll("[data-section-slot]")].findIndex((e) => e.getBoundingClientRect().bottom > 80));

async function syncConfigCall(method, body, { base = BASE, login } = {}) {
  const res = await fetch(`${base}/api/sync-config`, {
    method,
    headers: { "content-type": "application/json", cookie: `padsync_session=${sessionToken(login)}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`${method} /api/sync-config: ${res.status} ${await res.text()}`);
  return res.json();
}

/**
 * Sets the room's sync config to `patch` and returns `restore()`, which puts back what it was. The
 * caller runs it in `finally`; an interrupted run (Ctrl-C) restores it too.
 */
export async function setSyncConfig(patch, opts = {}) {
  const saved = syncFields(await syncConfigCall("GET", undefined, opts));
  let restored = null;
  const restore = () => (restored ??= syncConfigCall("PUT", saved, opts).then(() => undefined));
  const onSignal = (signal) => {
    restore().catch((e) => console.error(`Couldn't restore the sync config: ${e.message}`)).finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await syncConfigCall("PUT", patch, opts);
  } catch (e) {
    await restore().catch(() => {});
    throw e;
  }
  return async () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    try {
      await restore();
    } catch (e) {
      // Logged, not thrown, so it never hides the check's own failure.
      console.error(`Couldn't restore the sync config: ${e.message}`);
      process.exitCode = 1;
    }
  };
}

/**
 * Creates an isolated room handle backed by a test-* login (when running in suite.mjs or when
 * PADSYNC_TEST_ROOM is set), optionally sharing a parent Playwright Browser instance.
 */
export async function createRoom(name, opts = {}) {
  const base = opts.base ?? BASE;
  const login = opts.login ?? (opts.browser ? makeRoomName(name) : (process.env.PADSYNC_TEST_ROOM || "pclk"));
  const token = sessionToken(login);
  const isTestRoom = TEST_ROOM_RE.test(login);
  const browser = opts.browser ?? null;
  const withOfflineSlot = opts.withOfflineSlot ?? ((fn) => fn());
  const closers = [];

  if (opts.fastSync !== false) {
    const patch = typeof opts.fastSync === "object" && opts.fastSync ? opts.fastSync : FAST_SYNC_CONFIG;
    if (isTestRoom) {
      await syncConfigCall("PUT", patch, { base, login });
    } else {
      closers.push(await setSyncConfig(patch, { base, login }));
    }
  }

  const headers = (extra = {}, { bearer } = {}) => ({
    "content-type": "application/json",
    ...(bearer
      ? { authorization: `Bearer ${bearer}`, ...(isTestRoom ? { "x-padsync-test-room": login } : {}) }
      : { cookie: `padsync_session=${token}` }),
    ...extra,
  });

  async function api(urlPath, init = {}) {
    const { bearer, headers: extraHeaders, ...rest } = init;
    const res = await fetch(base + urlPath, {
      ...rest,
      headers: headers(extraHeaders, { bearer }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${rest.method ?? "GET"} ${urlPath}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  }

  async function openDevices({ phone = false, withPhone = false } = {}) {
    const g = await group(["mac", phone ? "iphone" : "ipad", ...(withPhone ? ["iphone"] : [])], { browser, base, login });
    closers.push(g.close);
    const [macClient, ipadClient, extra] = g.clients;
    return { mac: macClient, ipad: ipadClient, ...(extra ? { phone: extra } : {}), close: g.close };
  }

  async function openOne(role) {
    const g = await group([role], { browser, base, login });
    closers.push(g.close);
    return { ...g.clients[0], close: g.close };
  }

  async function upload(bytes, fileName, notebookId, uploadOpts = {}) {
    const { upload: uploadPdf } = await import("./pdf-fixture.mjs");
    return uploadPdf(bytes, fileName, notebookId, { ...uploadOpts, base, login });
  }

  async function close() {
    const list = closers.splice(0).reverse();
    for (const fn of list) {
      try { await fn(); } catch { /* ignore cleanup error */ }
    }
  }

  return {
    login,
    token,
    base,
    browser,
    isTestRoom,
    headers,
    api,
    setSyncConfig: (patch) => setSyncConfig(patch, { base, login }),
    devices: openDevices,
    mac: () => openOne("mac"),
    ipad: () => openOne("ipad"),
    importFile: (page, file) => importFile(page, file, base),
    offlineReady: (page, ms) => withOfflineSlot(() => offlineReady(page, ms)),
    withOfflineSlot,
    waitForWs,
    upload,
    close,
  };
}

/**
 * Seeds a notebook and its HTML sections directly through POST /api/sync, bypassing the Library
 * file-importer UI for scenarios that don't test importing.
 */
export async function seedNotebook(room, { id, title, doc, width, folderId, sections, extraChanges = [] }) {
  const t = Date.now();
  const nbId = id ?? `nb-${t}-${crypto.randomBytes(3).toString("hex")}`;
  let seq = 0;
  const hlc = () => `${t}-${String(++seq).padStart(4, "0")}-seed`;
  const changes = [
    ...extraChanges.map((c) => ({ ...c, hlc: c.hlc ?? hlc() })),
    {
      id: nbId,
      kind: "notebook",
      notebookId: nbId,
      parentId: "",
      deleted: 0,
      hlc: hlc(),
      data: {
        title,
        createdAt: t,
        ...(doc ? { doc } : {}),
        ...(folderId ? { folderId } : {}),
      },
    },
    ...sections.map((s, i) => ({
      id: s.id ?? `${nbId}-s${i + 1}`,
      kind: "section",
      notebookId: nbId,
      parentId: "",
      deleted: 0,
      hlc: hlc(),
      data: {
        order: i,
        title: s.title,
        blocks: [],
        template: "dots",
        createdAt: t,
        minHeight: s.minHeight ?? 500,
        html: {
          body: s.body,
          css: s.css ?? "",
          ...(s.concept ? { concept: s.concept } : {}),
          ...(s.width ?? width ? { width: s.width ?? width } : {}),
        },
      },
    })),
  ];
  await room.api("/api/sync", {
    method: "POST",
    body: JSON.stringify({ since: 0, events: [], changes }),
  });
  return { id: nbId, sectionIds: changes.filter((c) => c.kind === "section").map((c) => c.id) };
}
