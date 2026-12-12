// Pure helpers for the two-device harness (serve.mjs, devices.mjs), kept free of side effects so
// tests/two-device-harness.test.ts can check them on any platform.
import path from "node:path";

/** Keep long waits and audible probes independent and explicitly requested. */
export function macCheckOptions(args, parkOverride) {
  const parkMs = Number(parkOverride ?? (args.includes("--soak") ? 600_000 : 0));
  if (!Number.isSafeInteger(parkMs) || parkMs < 0) throw new Error("Invalid PARK_MS");
  return { audio: args.includes("--audio"), parkMs };
}

/** Every descendant of `root` in a `ps -A -o pid=,ppid=` listing (children, grandchildren, ...). */
export function descendantPids(psOutput, root) {
  const children = new Map();
  for (const line of psOutput.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const out = new Set();
  const queue = [...(children.get(root) ?? [])];
  while (queue.length) {
    const pid = queue.shift();
    if (out.has(pid) || pid === root) continue;
    out.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return [...out];
}

/** Loopback (or any-address) TCP ports in LISTEN state from `lsof -nP -iTCP -sTCP:LISTEN` output. */
export function lsofListenPorts(text) {
  const ports = text.split("\n").map((l) => l.match(/(?:127\.0\.0\.1|\*):(\d+) \(LISTEN\)/)?.[1]).filter(Boolean).map(Number);
  return [...new Set(ports)];
}

/** Listening loopback/any-address ports in /proc/net/tcp whose socket inode is in `inodes` (Linux without lsof). */
export function procListenPorts(procNetTcp, inodes) {
  const ports = [];
  for (const line of procNetTcp.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== "0A") continue; // 0A: LISTEN
    const [addr, port] = cols[1].split(":");
    if (addr !== "0100007F" && addr !== "00000000") continue; // 127.0.0.1, 0.0.0.0
    if (inodes.has(cols[9])) ports.push(parseInt(port, 16));
  }
  return [...new Set(ports)];
}

/** Where Playwright keeps downloaded browsers on this machine, or null if unknown. */
export function playwrightCacheRoot({ env, platform, home }) {
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== "0") return env.PLAYWRIGHT_BROWSERS_PATH;
  if (platform === "darwin") return path.join(home, "Library/Caches/ms-playwright");
  if (platform === "linux") return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "ms-playwright");
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData/Local"), "ms-playwright");
  return null;
}

/** The executable inside a Playwright chromium-<rev> folder, by platform and architecture, likeliest first. */
export function chromiumExecutables(platform, arch) {
  const testing = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  if (platform === "darwin") {
    // An Apple Silicon Mac also runs the Intel build (Rosetta); an Intel Mac can't run the arm64 one.
    const intel = [`chrome-mac-x64/${testing}`, `chrome-mac/${testing}`, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"];
    return arch === "arm64" ? [`chrome-mac-arm64/${testing}`, ...intel] : intel;
  }
  if (platform === "linux") return arch === "arm64" ? ["chrome-linux-arm64/chrome", "chrome-linux/chrome"] : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  if (platform === "win32") return ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"];
  return [];
}

/**
 * A Chromium to drive: $CHROME, else the one this playwright-core expects, else the newest one in
 * Playwright's download cache for this platform (a newer `npx playwright install` than the
 * package's own revision).
 */
export function findChrome({ env, platform, arch, home, builtIn, exists, list }) {
  if (env.CHROME) {
    if (!exists(env.CHROME)) throw new Error(`CHROME is set to ${env.CHROME}, which doesn't exist.`);
    return env.CHROME;
  }
  let own = "";
  try { own = builtIn() ?? ""; } catch { /* no browser registered for this platform */ }
  if (own && exists(own)) return own;
  const cache = playwrightCacheRoot({ env, platform, home });
  let dirs = [];
  try { dirs = cache && exists(cache) ? list(cache) : []; } catch { dirs = []; }
  dirs = dirs.filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
  for (const d of dirs) {
    for (const rel of chromiumExecutables(platform, arch)) {
      const file = path.join(cache, d, rel);
      if (exists(file)) return file;
    }
  }
  throw new Error(`No Chromium found${cache ? ` in ${cache}` : ""}: set CHROME, or run \`npx playwright install chromium\` once.`);
}

/** The settable timing fields of a GET /api/sync-config reply: numbers only, `admin` and the like dropped. */
export function syncFields(config) {
  return Object.fromEntries(Object.entries(config ?? {}).filter(([key, value]) => key !== "admin" && typeof value === "number" && Number.isFinite(value)));
}
