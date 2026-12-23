// Fails when the committed golden fixtures (docs/native-app-plan.md step 0.3) differ from what the
// TypeScript produces now: regenerates them into a temp tree and compares byte for byte, so a TS
// change that alters a ported module's output can't land without updated goldens (and Swift).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Floats may differ in the last bit between CPUs (arm64 Macs vs x64 CI), so a byte difference falls
// back to comparing the JSON, with numbers equal within 1e-12 relative: the tolerance the Swift
// tests use (Golden.swift's jsonDifference).
const same = (x, y) => {
  if (typeof x === "number" && typeof y === "number") return x === y || Math.abs(x - y) <= Math.max(Math.abs(x), Math.abs(y)) * 1e-12;
  if (x === null || y === null || typeof x !== "object" || typeof y !== "object") return x === y;
  if (Array.isArray(x) !== Array.isArray(y)) return false;
  const kx = Object.keys(x), ky = Object.keys(y);
  return kx.length === ky.length && kx.every((k) => Object.hasOwn(y, k) && same(x[k], y[k]));
};

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const committed = path.join(root, "ios/Packages/PadModel/Tests/PadModelTests/Golden");
const fresh = mkdtempSync(path.join(tmpdir(), "padsync-golden-"));
const vitest = path.join(root, "node_modules/.bin/vitest");
try {
  execFileSync(vitest, ["run", "--config", "vitest.golden.config.mts"], { cwd: root, stdio: "inherit", env: { ...process.env, TZ: "Asia/Singapore", GOLDEN_OUT: fresh } });
  const a = readdirSync(committed).filter((f) => f.endsWith(".json")).sort();
  const b = readdirSync(fresh).filter((f) => f.endsWith(".json")).sort();
  const problems = [];
  for (const f of new Set([...a, ...b])) {
    if (!a.includes(f)) problems.push(`${f}: produced but not committed`);
    else if (!b.includes(f)) problems.push(`${f}: committed but no longer produced`);
    else {
      const x = readFileSync(path.join(committed, f)), y = readFileSync(path.join(fresh, f));
      if (!x.equals(y) && !same(JSON.parse(x.toString()), JSON.parse(y.toString()))) problems.push(`${f}: stale`);
    }
  }
  if (problems.length) {
    console.error(`Golden fixtures out of date (run npm run golden:update, then update the Swift port):\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`Golden fixtures up to date (${a.length} families).`);
} finally {
  rmSync(fresh, { recursive: true, force: true });
}
