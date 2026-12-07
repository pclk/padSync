// The ported-files manifest (docs/native-app-plan.md §3.1): each TypeScript file with a Swift twin
// is listed in ios/Packages/PORTED.json with the hash of the version the twin was checked against.
// A change to a listed TS file fails this check until the manifest is bumped in the same PR — the
// nudge to update (and re-review) the Swift port, which goldens alone miss for a new branch no
// fixture covers. `node scripts/check-ported.mjs --update` rewrites the hashes after that review.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const file = path.join(root, "ios/Packages/PORTED.json");
const manifest = JSON.parse(readFileSync(file, "utf8"));
const update = process.argv.includes("--update");
const hash = (p) => createHash("sha256").update(readFileSync(path.join(root, p))).digest("hex");
const problems = [];
for (const entry of manifest.files) {
  for (const p of [entry.ts, ...[entry.swift].flat()]) if (!existsSync(path.join(root, p))) problems.push(`${p}: listed but missing`);
  if (!existsSync(path.join(root, entry.ts))) continue;
  const now = hash(entry.ts);
  if (update) entry.sha256 = now;
  else if (entry.sha256 !== now) problems.push(`${entry.ts} changed: check ${[entry.swift].flat().join(", ")} still matches, then run node scripts/check-ported.mjs --update`);
}
if (update) {
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Ported-files manifest updated (${manifest.files.length} files).`);
} else if (problems.length) {
  console.error(`Ported-files manifest:\n  ${problems.join("\n  ")}`);
  process.exit(1);
} else console.log(`Ported files unchanged (${manifest.files.length}).`);
