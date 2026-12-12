// The two-device harness's pure helpers (scripts/two-device/lib.mjs), on any platform.
import { describe, expect, it } from "vitest";
import { chromiumExecutables, descendantPids, findChrome, lsofListenPorts, macCheckOptions, playwrightCacheRoot, procListenPorts, syncFields } from "../scripts/two-device/lib.mjs";

it("keeps Mac checks silent and immediate unless explicitly requested", () => {
  expect(macCheckOptions([], undefined)).toEqual({ audio: false, parkMs: 0 });
  expect(macCheckOptions(["--soak"], undefined)).toEqual({ audio: false, parkMs: 600_000 });
  expect(macCheckOptions(["--audio"], undefined)).toEqual({ audio: true, parkMs: 0 });
  expect(macCheckOptions(["--audio", "--soak"], "500")).toEqual({ audio: true, parkMs: 500 });
  expect(() => macCheckOptions([], "-1")).toThrow("Invalid PARK_MS");
});

describe("workerd discovery", () => {
  const ps = ["  1     0", " 100     1", " 101   100", " 102   101", " 103   102", " 200     1", " 201   200", " 104   101"].join("\n");
  it("walks the whole tree below the spawned vite, and nothing beside it", () => {
    expect(descendantPids(ps, 100).sort()).toEqual([101, 102, 103, 104]);
    expect(descendantPids(ps, 200)).toEqual([201]);
    expect(descendantPids(ps, 999)).toEqual([]);
  });
  it("reads listening loopback ports from lsof", () => {
    const out = `COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
workerd 103 me 13u IPv4 0x1 0t0 TCP 127.0.0.1:61268 (LISTEN)
workerd 103 me 18u IPv4 0x2 0t0 TCP 127.0.0.1:61269 (LISTEN)
node    101 me 20u IPv6 0x3 0t0 TCP [::1]:8788 (LISTEN)
workerd 103 me 19u IPv4 0x4 0t0 TCP *:61270 (LISTEN)`;
    expect(lsofListenPorts(out)).toEqual([61268, 61269, 61270]);
  });
  it("reads listening ports owned by given socket inodes from /proc/net/tcp", () => {
    const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:EF54 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001 1
   1: 0100007F:EF55 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5002 1
   2: 0100007F:EF56 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 5003 1
   3: 0A000001:EF57 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004 1`;
    expect(procListenPorts(tcp, new Set(["5001", "5003", "5004"]))).toEqual([0xef54]);
  });
});

describe("Chromium discovery", () => {
  const home = "/home/me";
  const base = { env: {}, home, builtIn: () => "", list: () => [] as string[] };
  it("honours CHROME, and says so when it's missing", () => {
    expect(findChrome({ ...base, env: { CHROME: "/c" }, platform: "linux", arch: "x64", exists: () => true })).toBe("/c");
    expect(() => findChrome({ ...base, env: { CHROME: "/c" }, platform: "linux", arch: "x64", exists: () => false })).toThrow(/CHROME/);
  });
  it("prefers Playwright's own executable", () => {
    expect(findChrome({ ...base, builtIn: () => "/pw/chrome", platform: "linux", arch: "x64", exists: (f: string) => f === "/pw/chrome" })).toBe("/pw/chrome");
  });
  it("finds a Linux download in ~/.cache, newest first", () => {
    const want = "/home/me/.cache/ms-playwright/chromium-1300/chrome-linux64/chrome";
    const files = new Set(["/home/me/.cache/ms-playwright", want, "/home/me/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome"]);
    expect(findChrome({ ...base, builtIn: () => { throw new Error("none"); }, list: () => ["chromium-1200", "chromium-1300", "ffmpeg-1"], platform: "linux", arch: "x64", exists: (f: string) => files.has(f) })).toBe(want);
  });
  it("finds an Intel Mac download, and honours PLAYWRIGHT_BROWSERS_PATH", () => {
    const want = "/b/chromium-1/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    expect(findChrome({ ...base, env: { PLAYWRIGHT_BROWSERS_PATH: "/b" }, list: () => ["chromium-1"], platform: "darwin", arch: "x64", exists: (f: string) => f === "/b" || f === want })).toBe(want);
  });
  it("knows each platform's cache and binaries", () => {
    expect(playwrightCacheRoot({ env: {}, platform: "darwin", home })).toBe("/home/me/Library/Caches/ms-playwright");
    expect(playwrightCacheRoot({ env: { XDG_CACHE_HOME: "/x" }, platform: "linux", home })).toBe("/x/ms-playwright");
    expect(chromiumExecutables("darwin", "arm64")[0]).toMatch(/^chrome-mac-arm64\//);
    expect(chromiumExecutables("darwin", "x64").some((p: string) => p.includes("arm64"))).toBe(false);
  });
  it("throws an actionable error when nothing is installed", () => {
    expect(() => findChrome({ ...base, platform: "linux", arch: "x64", exists: () => false })).toThrow(/playwright install chromium/);
  });
});

it("keeps only the settable sync fields, so a restore PUT isn't refused", () => {
  expect(syncFields({ debounceMs: 400, followMs: 100, admin: true, label: "x", bad: NaN })).toEqual({ debounceMs: 400, followMs: 100 });
});
