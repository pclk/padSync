// Two signed-in devices against a local Worker: a desktop "Mac" and a touch "iPad" running the web
// editor, which writes the same presence, chat and dialogue rows as the native app. See README.md.
import { chromium } from "playwright-core";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findChrome, syncFields } from "./lib.mjs";

export const BASE = process.env.BASE ?? "http://localhost:8787";
// Must match SESSION_SECRET in worker/.dev.vars.
const SECRET = process.env.SESSION_SECRET ?? "local-session-secret-for-testing-only";

/** A Chromium to drive: $CHROME, else Playwright's own for this platform, else the newest one it has downloaded. */
export function chrome() {
  return findChrome({
    env: process.env, platform: process.platform, arch: process.arch, home: os.homedir(),
    builtIn: () => chromium.executablePath(), exists: existsSync, list: readdirSync,
  });
}

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** A padsync_session cookie as worker/src/api/router.ts signs it. */
export function sessionToken(login = "pclk") {
  const payload = b64url(JSON.stringify({ login, exp: Date.now() + 86_400_000 }));
  return `${payload}.${b64url(crypto.createHmac("sha256", SECRET).update(payload).digest())}`;
}

// Fresh profiles each run: a kept one would keep its service worker, and with it an old build.
async function open(name, root, opts) {
  const ctx = await chromium.launchPersistentContext(path.join(root, name), { executablePath: chrome(), headless: !process.env.HEADED, ...opts });
  await ctx.addCookies([{ name: "padsync_session", value: sessionToken(), url: BASE }]);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.error(`[${name}] page error: ${e.message}`));
  return { ctx, page };
}

/** `phone`: the second device is an iPhone instead of the iPad. `withPhone`: an iPhone as well, as `phone`. */
export async function devices({ phone = false, withPhone = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "padsync-devices-"));
  const mac = await open("mac", root, { viewport: { width: 1512, height: 945 } });
  const ipad = await open(phone ? "iphone" : "ipad", root, {
    viewport: phone ? { width: 390, height: 844 } : { width: 1376, height: 1032 },
    hasTouch: true,
    userAgent: phone ? "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1" : "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  const iphone = withPhone ? await open("iphone", root, {
    viewport: { width: 390, height: 844 }, hasTouch: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  }) : null;
  return {
    mac,
    ipad,
    ...(iphone ? { phone: iphone } : {}),
    close: async () => {
      await mac.ctx.close();
      await ipad.ctx.close();
      await iphone?.ctx.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** One signed-in desktop browser, the "Mac", for checks whose other device isn't a browser. */
export async function mac() {
  const root = mkdtempSync(path.join(os.tmpdir(), "padsync-devices-"));
  const device = await open("mac", root, { viewport: { width: 1512, height: 945 } });
  return {
    ...device,
    close: async () => {
      await device.ctx.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** One signed-in touch "iPad" browser, for checks whose Mac isn't a browser (mac-app.mjs). */
export async function ipad() {
  const root = mkdtempSync(path.join(os.tmpdir(), "padsync-devices-"));
  const device = await open("ipad", root, {
    viewport: { width: 1376, height: 1032 },
    hasTouch: true,
    userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  return {
    ...device,
    close: async () => {
      await device.ctx.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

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

/** Polls `check` until it returns something truthy; the value and how long it took, or null after `ms`. */
/** Waits until the page's service worker has installed the build (it fetches all of it first, which
 *  takes a while on a slow runner) and controls the page: only then does the page load offline. */
export async function offlineReady(page, ms = 60_000) {
  await page.waitForFunction(async () => (await navigator.serviceWorker.ready) && !!navigator.serviceWorker.controller, null, { timeout: ms });
}

export async function until(check, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await check();
    if (v) return { value: v, ms: Date.now() - t0 };
    await wait(200);
  }
  return null;
}

/** Imports a file from the Library and returns the new notebook's id. */
export async function importFile(page, file) {
  await page.goto(BASE + "/", { waitUntil: "load" });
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

/** The index of the first section showing below the top bar. */
export const sectionOnScreen = (page) =>
  page.evaluate(() => [...document.querySelectorAll("[data-section-slot]")].findIndex((e) => e.getBoundingClientRect().bottom > 80));

async function syncConfigCall(method, body) {
  const res = await fetch(`${BASE}/api/sync-config`, {
    method,
    headers: { "content-type": "application/json", cookie: `padsync_session=${sessionToken()}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`${method} /api/sync-config: ${res.status} ${await res.text()}`);
  return res.json();
}

/**
 * Sets the room's sync config to `patch` and returns `restore()`, which puts back what it was. The
 * caller runs it in `finally`; an interrupted run (Ctrl-C) restores it too.
 */
export async function setSyncConfig(patch) {
  const saved = syncFields(await syncConfigCall("GET"));
  let restored = null;
  const restore = () => (restored ??= syncConfigCall("PUT", saved).then(() => undefined));
  const onSignal = (signal) => {
    restore().catch((e) => console.error(`Couldn't restore the sync config: ${e.message}`)).finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await syncConfigCall("PUT", patch);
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
