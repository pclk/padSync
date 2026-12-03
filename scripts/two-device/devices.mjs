// Two signed-in devices against a local Worker: a desktop "Mac" and a touch "iPad" running the web
// editor, which writes the same presence, chat and dialogue rows as the native app. See README.md.
import { chromium } from "playwright-core";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const BASE = process.env.BASE ?? "http://localhost:8787";
// Must match SESSION_SECRET in worker/.dev.vars.
const SECRET = process.env.SESSION_SECRET ?? "local-session-secret-for-testing-only";

/** A Chromium to drive: $CHROME, else the newest one Playwright has downloaded. */
function chrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9))) : [];
  for (const d of dirs) {
    const app = path.join(cache, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (existsSync(app)) return app;
  }
  throw new Error("No Chromium found: set CHROME, or run `npx playwright install chromium` once.");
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

export async function devices({ phone = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "padsync-devices-"));
  const mac = await open("mac", root, { viewport: { width: 1512, height: 945 } });
  const ipad = await open(phone ? "iphone" : "ipad", root, {
    viewport: phone ? { width: 390, height: 844 } : { width: 1376, height: 1032 },
    hasTouch: true,
    userAgent: phone ? "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1" : "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  return {
    mac,
    ipad,
    close: async () => {
      await mac.ctx.close();
      await ipad.ctx.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `check` until it returns something truthy; the value and how long it took, or null after `ms`. */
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
  // An empty library shows the import box; one with notebooks keeps it behind its Import button.
  const input = page.locator("input[type=file]");
  const button = page.getByRole("button", { name: /^Import$/ });
  await until(async () => (await input.count()) || (await button.count()), 30_000);
  if (!(await input.count())) await button.first().click();
  await input.first().waitFor({ state: "attached", timeout: 10_000 });
  await page.setInputFiles("input[type=file]", file);
  await page.waitForURL(/\/notebook\?id=/, { timeout: 30_000 });
  return new URL(page.url()).searchParams.get("id");
}

/** The index of the first section showing below the top bar. */
export const sectionOnScreen = (page) =>
  page.evaluate(() => [...document.querySelectorAll("[data-section-id]")].findIndex((e) => e.getBoundingClientRect().bottom > 80));
