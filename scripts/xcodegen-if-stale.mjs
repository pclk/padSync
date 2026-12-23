#!/usr/bin/env node
// Regenerates ios/PadSync.xcodeproj or mac/PadSyncMac.xcodeproj only when project.yml,
// Config/*.xcconfig, or the sorted list of file paths under declared source/resource
// directories changes. Always runs the reader build script(s) first (no-ops when cached).
//
//   node scripts/xcodegen-if-stale.mjs <ios|mac>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const target = process.argv[2];
if (target !== "ios" && target !== "mac") {
  console.error("usage: node scripts/xcodegen-if-stale.mjs <ios|mac>");
  process.exit(2);
}

const dir = path.join(repo, target);
const projFile = path.join(dir, target === "ios" ? "PadSync.xcodeproj/project.pbxproj" : "PadSyncMac.xcodeproj/project.pbxproj");
const hashFile = path.join(dir, ".xcodegen-hash");
const ymlFile = path.join(dir, "project.yml");

// 1. Always run the reader build scripts first (Track A makes these <20 ms when cached).
if (process.env.PADSYNC_SKIP_READER_BUILD !== "1") {
  const scripts = target === "ios"
    ? ["scripts/build-chat-reader.mjs"]
    : ["mac/reader/build.mjs", "scripts/build-chat-reader.mjs"];
  for (const rel of scripts) {
    execFileSync(process.execPath, [path.join(repo, rel)], { cwd: dir, stdio: "inherit" });
  }
}

// 2. Collect declared source/resource paths from project.yml (paths only, not file contents).
const ymlText = readFileSync(ymlFile, "utf8");
const sourcePaths = [];
let inTargets = false;
let inSources = false;
let sourcesIndent = -1;
for (const rawLine of ymlText.split(/\r?\n/)) {
  const line = rawLine.replace(/\s+#.*$/, "");
  if (!line.trim()) continue;
  const indent = line.match(/^ */)[0].length;
  if (indent === 0) {
    inTargets = /^targets:\s*$/.test(line);
    inSources = false;
    sourcesIndent = -1;
    continue;
  }
  if (!inTargets) continue;
  if (/^\s+sources:\s*$/.test(line)) {
    inSources = true;
    sourcesIndent = indent;
    continue;
  }
  if (inSources && indent <= sourcesIndent) {
    inSources = false;
    sourcesIndent = -1;
    continue;
  }
  if (inSources) {
    const m = line.match(/^\s*-\s*path:\s*([^\s]+)/);
    if (m) sourcePaths.push(m[1]);
  }
}

function walkPaths(baseAbs, out) {
  let entries;
  try {
    entries = readdirSync(baseAbs, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (e.name === ".DS_Store") continue;
    const full = path.join(baseAbs, e.name);
    if (e.isDirectory()) {
      walkPaths(full, out);
    } else {
      out.push(path.relative(dir, full));
    }
  }
}

// 3. Compute SHA-256 of project.yml, Config/*.xcconfig, and sorted declared file paths.
const hash = createHash("sha256");
hash.update("project.yml\0");
hash.update(ymlText);
hash.update("\0");

const configDir = path.join(dir, "Config");
if (existsSync(configDir)) {
  const configs = readdirSync(configDir).filter((f) => f.endsWith(".xcconfig")).sort();
  for (const f of configs) {
    hash.update(`Config/${f}\0`);
    hash.update(readFileSync(path.join(configDir, f)));
    hash.update("\0");
  }
}

const allPaths = [];
for (const sp of [...new Set(sourcePaths)].sort()) {
  const abs = path.resolve(dir, sp);
  allPaths.push(`decl:${sp}:${existsSync(abs) ? 1 : 0}`);
  walkPaths(abs, allPaths);
}
allPaths.sort();
hash.update(allPaths.join("\n"));
const digest = hash.digest("hex");

// 4. Skip xcodegen when up to date (preserving .xcodeproj mtime).
const current = existsSync(hashFile) ? readFileSync(hashFile, "utf8").trim() : "";
if (process.env.XCODEGEN !== "1" && current === digest && existsSync(projFile)) {
  process.exit(0);
}

// 5. Regenerate project. Reader scripts already ran above, so skip preGenCommand.
execFileSync("xcodegen", [], {
  cwd: dir,
  env: { ...process.env, PADSYNC_SKIP_PREGEN: "1" },
  stdio: "inherit",
});
writeFileSync(hashFile, `${digest}\n`);
