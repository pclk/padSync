// Two headless fixtures with the same bundle ID and executable name.
// Never replace or close the user's installed app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { until } from "../../_lib/padsync.mjs";

test("install replaces only the destination and leaves the other copy running", { skip: process.platform !== "darwin" }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "padsync-install-test-"));
  const source = path.join(root, "Release.app");
  const installed = path.join(root, "Installed.app");
  const debug = path.join(root, "Debug.app");
  const pid = (app) => {
    try { return Number(readFileSync(app + ".pid", "utf8")); } catch { return null; }
  };
  try {
    mkdirSync(path.join(source, "Contents/MacOS"), { recursive: true });
    writeFileSync(path.join(source, "Contents/Info.plist"), `<plist version="1.0"><dict>
      <key>CFBundleExecutable</key><string>padSync</string>
      <key>CFBundleIdentifier</key><string>test.padsync.install.p${process.pid}</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>LSUIElement</key><true/>
    </dict></plist>`);
    const fixture = path.join(root, "main.swift");
    writeFileSync(fixture, `import AppKit
      let app = NSApplication.shared
      try String(getpid()).write(toFile: Bundle.main.bundlePath + ".pid", atomically: true, encoding: .utf8)
      DispatchQueue.main.asyncAfter(deadline: .now() + 60) { app.terminate(nil) }
      app.run()`);
    execFileSync("swiftc", [fixture, "-o", path.join(source, "Contents/MacOS/padSync")]);
    for (const app of [installed, debug]) {
      execFileSync("ditto", [source, app]);
      execFileSync("open", ["-n", app]);
      assert.ok(await until(() => pid(app), 5000, 100));
    }
    const original = pid(installed);
    const other = pid(debug);
    execFileSync("swift", [path.join(import.meta.dirname, "install-mac.swift"), source, installed], { timeout: 30000 });
    assert.ok(await until(() => pid(installed) && pid(installed) !== original, 5000, 100));
    assert.throws(() => process.kill(original, 0), { code: "ESRCH" });
    assert.equal(pid(debug), other);
    process.kill(other, 0);
  } finally {
    for (const app of [installed, debug]) {
      const id = pid(app);
      if (id) try { process.kill(id); } catch { /* already exited */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
