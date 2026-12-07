// Fails when the committed golden fixtures (docs/native-app-plan.md step 0.3) differ from what the
// TypeScript produces now: regenerates them into a temp tree and compares byte for byte, so a TS
// change that alters a ported module's output can't land without updated goldens (and Swift).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const committed = path.join(root, "ios/Packages/PadModel/Tests/PadModelTests/Golden");
const fresh = mkdtempSync(path.join(tmpdir(), "padsync-golden-"));
try {
  execFileSync("npx", ["vitest", "run", "--config", "vitest.golden.config.mts"], { cwd: root, stdio: "inherit", env: { ...process.env, GOLDEN_OUT: fresh } });
  const a = readdirSync(committed).filter((f) => f.endsWith(".json")).sort();
  const b = readdirSync(fresh).filter((f) => f.endsWith(".json")).sort();
  const problems = [];
  for (const f of new Set([...a, ...b])) {
    if (!a.includes(f)) problems.push(`${f}: produced but not committed`);
    else if (!b.includes(f)) problems.push(`${f}: committed but no longer produced`);
    else if (!readFileSync(path.join(committed, f)).equals(readFileSync(path.join(fresh, f)))) problems.push(`${f}: stale`);
  }
  if (problems.length) {
    console.error(`Golden fixtures out of date (run npm run golden:update, then update the Swift port):\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`Golden fixtures up to date (${a.length} families).`);
} finally {
  rmSync(fresh, { recursive: true, force: true });
}
