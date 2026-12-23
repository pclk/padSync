// Builds the iPad app's bundled block renderer (ios/renderer) into ios/PadSync/Renderer: the
// web's own section components, Tailwind CSS, KaTeX and highlight.js styles, no server needed.
//
// Its inputs are everything ios/renderer/main.tsx imports (SectionContent.tsx and StudyBlocks.tsx,
// and through them html-page.ts, markdown.ts, types.ts; study-file.ts, reading.ts, context.ts,
// section-span.ts, ...), src/globals.css, ios/renderer/index.html, and the katex and
// highlight.js packages. The output is committed, so after changing any of them:
//   npm run build:ios-renderer
// CI runs `npm run check:ios-renderer` (this script with --check), which builds into a temporary
// folder and fails if anything differs from what's committed. The build is deterministic for that:
// Tailwind's candidates are sorted, and only the font files the renderer uses are copied.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { build } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const committed = path.join(root, "ios/PadSync/Renderer");
const SHARED_CACHE_ROOT = path.join(os.homedir(), ".padsync/build-cache");
const LOCAL_CACHE_ROOT = path.join(root, "node_modules/.cache/padsync-build");
const cacheRoots = () => [SHARED_CACHE_ROOT, LOCAL_CACHE_ROOT];

const IMPORT_RE = /\b(?:from\s+["']([^"']+)["']|import\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\))/g;
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".css", "/index.ts", "/index.tsx"];

async function isFile(p) {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

async function resolveLocalImport(spec, fromFile) {
  let base;
  if (spec.startsWith("@/")) base = path.join(root, "src", spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec);
  else return null;
  for (const ext of RESOLVE_EXTS) {
    const candidate = base + ext;
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/** Transitive local files imported by `entries` plus any extra explicit files. */
export async function hashBuildInputs(entries, extraFiles = []) {
  const seen = new Set();
  const stack = [];
  for (const entry of entries) {
    const resolved = path.resolve(entry);
    if (!seen.has(resolved) && await isFile(resolved)) {
      seen.add(resolved);
      stack.push(resolved);
    }
  }
  while (stack.length) {
    const file = stack.pop();
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) continue;
    const text = await readFile(file, "utf8").catch(() => "");
    IMPORT_RE.lastIndex = 0;
    for (const match of text.matchAll(IMPORT_RE)) {
      const spec = match[1] || match[2] || match[3];
      const dep = await resolveLocalImport(spec, file);
      if (dep && !seen.has(dep)) {
        seen.add(dep);
        stack.push(dep);
      }
    }
  }
  for (const extra of extraFiles) {
    const resolved = path.resolve(extra);
    if (await isFile(resolved)) seen.add(resolved);
  }
  // Include dependency lockfile and Node version so upgrades always invalidate cached bundles.
  const h = createHash("sha256");
  h.update(`node:${process.version}\0`);
  for (const file of [...seen].sort()) {
    const data = await readFile(file).catch(() => null);
    if (!data) continue;
    h.update(path.relative(root, file));
    h.update("\0");
    h.update(data);
    h.update("\0");
  }
  return h.digest("hex");
}

/** Common style/lockfile inputs for anything calling buildRendererStyles(). */
export function styleInputs() {
  return [
    path.join(root, "scripts/build-ios-renderer.mjs"),
    path.join(root, "src/globals.css"),
    path.join(root, "src/components/SectionContent.tsx"),
    path.join(root, "src/components/StudyBlocks.tsx"),
    path.join(root, "ios/renderer/main.tsx"),
    path.join(root, "ios/renderer/index.html"),
    path.join(root, "package-lock.json"),
  ];
}

async function copyTree(src, dst) {
  await rm(dst, { recursive: true, force: true });
  await mkdir(path.dirname(dst), { recursive: true });
  if (process.platform === "darwin") {
    try {
      execFileSync("cp", ["-cR", src, dst], { stdio: "ignore" });
      return;
    } catch {
      // Cross-device or unsupported fs: fall through to fs.cp.
    }
  }
  await cp(src, dst, { recursive: true });
}

async function hasAllFiles(dir, requiredFiles) {
  for (const rel of requiredFiles) {
    if (!(await isFile(path.join(dir, rel)))) return false;
  }
  return true;
}

/**
 * Checks whether `outDir` is already built for `hash` (returns "up-to-date" without touching
 * mtimes), or restores it from `~/.padsync/build-cache/<kind>/<hash>` (returns "restored").
 */
export async function restoreBuildCache(kind, hash, outDir, requiredFiles) {
  const stampFile = path.join(outDir, ".build-hash");
  const cur = await readFile(stampFile, "utf8").catch(() => "");
  if (cur.trim() === hash && await hasAllFiles(outDir, requiredFiles)) return "up-to-date";
  for (const cacheRoot of cacheRoots()) {
    const cached = path.join(cacheRoot, kind, hash);
    if (await hasAllFiles(cached, requiredFiles)) {
      await copyTree(cached, outDir);
      await writeFile(stampFile, hash + "\n");
      return "restored";
    }
  }
  return "miss";
}

/** Atomically saves `outDir` into the shared build cache and stamps `<outDir>/.build-hash`. */
export async function saveBuildCache(kind, hash, outDir) {
  const stampFile = path.join(outDir, ".build-hash");
  await rm(stampFile, { force: true });
  for (const cacheRoot of cacheRoots()) {
    const kindDir = path.join(cacheRoot, kind);
    const dest = path.join(kindDir, hash);
    const tmp = path.join(kindDir, `.tmp-${hash}-${process.pid}-${randomUUID()}`);
    try {
      await mkdir(kindDir, { recursive: true });
      await copyTree(outDir, tmp);
      await rename(tmp, dest).catch(async (err) => {
        await rm(tmp, { recursive: true, force: true });
        // Another worktree/process may have populated the identical hash concurrently.
        if (err?.code !== "EEXIST" && err?.code !== "ENOTEMPTY" && err?.code !== "EPERM") throw err;
      });
      break;
    } catch {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
  await writeFile(stampFile, hash + "\n");
}

/** Deterministic SHA-256 digest of every non-dotfile under `dir`. */
export async function hashDir(dir) {
  const list = await files(dir).catch(() => null);
  if (!list) return null;
  const h = createHash("sha256");
  for (const rel of list) {
    h.update(rel);
    h.update("\0");
    h.update(await readFile(path.join(dir, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}

async function readVerifiedDigest(inHash) {
  for (const cacheRoot of cacheRoots()) {
    const hit = await readFile(path.join(cacheRoot, "ios-renderer-verified", `${inHash}.txt`), "utf8").catch(() => null);
    if (hit) return hit.trim();
  }
  return null;
}

async function writeVerifiedDigest(inHash, outHash) {
  for (const cacheRoot of cacheRoots()) {
    const dir = path.join(cacheRoot, "ios-renderer-verified");
    const dest = path.join(dir, `${inHash}.txt`);
    const tmp = path.join(dir, `.tmp-${inHash}-${process.pid}-${randomUUID()}`);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, outHash + "\n");
      await rename(tmp, dest);
      return;
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
}

/** Builds the renderer into `out` (emptied first). */
export async function buildRenderer(out) {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  await Promise.all([
    build({
      root,
      configFile: false,
      logLevel: "warn",
      resolve: { alias: { "@": path.join(root, "src") } },
      define: { "process.env.NODE_ENV": '"production"' },
      build: {
        outDir: out,
        emptyOutDir: false,
        copyPublicDir: false,
        lib: { entry: path.join(root, "ios/renderer/main.tsx"), formats: ["iife"], name: "padsyncRenderer", fileName: () => "renderer.js" },
        // "use client" means nothing in a bundle; every other warning still shows.
        rollupOptions: { onwarn: (warning, warn) => warning.code !== "MODULE_LEVEL_DIRECTIVE" && warn(warning) },
      },
    }),
    buildRendererStyles(out),
    cp(path.join(root, "ios/renderer/index.html"), path.join(out, "index.html")),
  ]);
}

/** Shared by the page renderer and the Mac Sources document viewer. */
export async function buildRendererStyles(out) {
  // Tailwind: only the classes the shared components use, on top of globals.css (theme, .paper,
  // prose). Sorted, so the file system's listing order never changes the CSS.
  const globals = path.join(root, "src/globals.css");
  const compiler = await compile(await readFile(globals, "utf8"), { base: path.dirname(globals), onDependency: () => {} });
  const scanner = new Scanner({ sources: [{ base: root, pattern: "src/components/{SectionContent,StudyBlocks}.tsx", negated: false }, { base: root, pattern: "ios/renderer/*.tsx", negated: false }] });
  const tailwind = compiler.build([...scanner.scan()].sort());

  const katexDir = path.join(root, "node_modules/katex/dist");
  const [katex, hljs] = await Promise.all([
    readFile(path.join(katexDir, "katex.min.css"), "utf8"),
    readFile(path.join(root, "node_modules/highlight.js/styles/github.css"), "utf8"),
  ]);
  await Promise.all([
    writeFile(path.join(out, "renderer.css"), `${katex}\n${hljs}\n${tailwind}`),
    cp(path.join(katexDir, "fonts"), path.join(out, "fonts"), { recursive: true, filter: (f) => !/\.(ttf|woff)$/.test(f) && !path.basename(f).startsWith(".") }),
  ]);
}

/** Relative paths of every file under `dir`, sorted; dotfiles (.DS_Store) aside. */
async function files(dir) {
  const out = [];
  async function walk(sub) {
    for (const entry of await readdir(path.join(dir, sub), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = path.join(sub, entry.name);
      if (entry.isDirectory()) await walk(rel);
      else out.push(rel.split(path.sep).join("/"));
    }
  }
  await walk("");
  return out.sort();
}

/** What differs between two built renderers: missing, extra and changed files. */
export async function compareRenderers(expected, actual) {
  const [want, have] = await Promise.all([files(expected), files(actual).catch(() => [])]);
  const problems = [];
  for (const f of want) if (!have.includes(f)) problems.push(`missing: ${f}`);
  for (const f of have) if (!want.includes(f)) problems.push(`not built: ${f}`);
  for (const f of want.filter((f) => have.includes(f))) {
    const [a, b] = await Promise.all([readFile(path.join(expected, f)), readFile(path.join(actual, f))]);
    if (!a.equals(b)) problems.push(`out of date: ${f}`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const inHash = await hashBuildInputs([path.join(root, "ios/renderer/main.tsx")], styleInputs());
  if (process.argv.includes("--check")) {
    const committedHash = await hashDir(committed);
    const verifiedHash = committedHash ? await readVerifiedDigest(inHash) : null;
    if (committedHash && verifiedHash === committedHash) {
      console.log("ios/PadSync/Renderer is up to date");
    } else {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "padsync-ios-renderer-"));
      try {
        await buildRenderer(tmp);
        const problems = await compareRenderers(tmp, committed);
        if (problems.length) {
          console.error(`ios/PadSync/Renderer doesn't match its sources:\n  ${problems.join("\n  ")}\nRun "npm run build:ios-renderer" and commit ios/PadSync/Renderer/.`);
          process.exitCode = 1;
        } else {
          if (committedHash) await writeVerifiedDigest(inHash, committedHash);
          console.log("ios/PadSync/Renderer is up to date");
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }
  } else {
    await buildRenderer(committed);
    const committedHash = await hashDir(committed);
    if (committedHash) await writeVerifiedDigest(inHash, committedHash);
    console.log("Built", path.relative(root, committed));
  }
}
