// The local Worker for the two-device checks, served directly by Miniflare (workerd) with WebSockets,
// Durable Object SQLite, R2, and static assets from out/ — no vite build/preview or TCP proxy needed.
// Bundles only worker/src/index.ts with rolldown into a content-hashed cache so restarts are ~0 ms build.
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const tStart = Date.now();
const PORT = Number(process.env.PORT ?? 8787);
const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, "../..");
const worker = path.join(repo, "worker");
const outDir = path.join(repo, "out");
const configPath = path.join(worker, "cloudflare.config.ts");

if (!existsSync(outDir)) {
  console.error(`Static frontend not found at ${outDir}. Run \`npm run build\` first.`);
  process.exit(1);
}

/** Reads key=value pairs from worker/.dev.vars. */
function readDevVars(file) {
  const vars = {};
  if (!existsSync(file)) return vars;
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

/** Extracts Worker runtime settings from worker/cloudflare.config.ts without executing cf/config. */
function readWorkerConfig(file) {
  const text = readFileSync(file, "utf8");
  const str = (re, fallback) => text.match(re)?.[1] ?? fallback;
  const list = (re, fallback) => {
    const m = text.match(re);
    if (!m) return fallback;
    return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
  };
  return {
    name: str(/\bname:\s*["']([^"']+)["']/, "padsync-sync"),
    compatibilityDate: str(/\bcompatibilityDate:\s*["']([^"']+)["']/, "2026-11-20"),
    compatibilityFlags: list(/\bcompatibilityFlags:\s*\[([^\]]*)\]/, []),
    allowedLogin: str(/\bALLOWED_GITHUB_LOGIN:\s*bindings\.text\(["']([^"']+)["']\)/, "pclk"),
    allowedOrigins: str(/\bALLOWED_ORIGINS:\s*bindings\.text\(["']([^"']+)["']\)/, "http://localhost:3000"),
    htmlHandling: str(/\bhtmlHandling:\s*["']([^"']+)["']/, "auto-trailing-slash"),
    notFoundHandling: str(/\bnotFoundHandling:\s*["']([^"']+)["']/, "404-page"),
    runWorkerFirst: list(/\brunWorkerFirst:\s*\[([^\]]*)\]/, ["/api/*", "/health", "/ws", "/bridge", "/admin/*", "/import", "/prompt"]),
  };
}

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.js", "/index.mjs"];

function resolveRelative(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const ext of RESOLVE_EXTS) {
    const candidate = base + ext;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* try next */ }
  }
  return null;
}

function collectWorkerInputs() {
  const seen = new Set();
  const queue = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:[cm]?ts|[cm]?js|tsx|jsx|json)$/.test(entry.name)) {
        if (!seen.has(full)) { seen.add(full); queue.push(full); }
      }
    }
  };
  walk(path.join(worker, "src"));
  // Follow relative imports into src/ and bridge/ so edits there always invalidate the cache.
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    const src = readFileSync(file, "utf8");
    IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_RE.exec(src))) {
      const resolved = resolveRelative(file, m[1] || m[2]);
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  for (const extra of [configPath, path.join(worker, "package-lock.json"), path.join(worker, "package.json")]) {
    if (existsSync(extra) && !seen.has(extra)) seen.add(extra);
  }
  return [...seen].sort();
}

function pickCacheDir() {
  const candidates = [
    path.join(os.homedir(), ".padsync/build-cache/worker-bundle"),
    path.join(worker, "node_modules/.cache/padsync-worker"),
  ];
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      return dir;
    } catch { /* try fallback */ }
  }
  throw new Error("Could not create worker bundle cache directory");
}

async function ensureWorkerBundle() {
  const inputs = collectWorkerInputs();
  const hash = crypto.createHash("sha256");
  hash.update("padsync-worker-bundle-v1\0");
  for (const file of inputs) {
    hash.update(path.relative(repo, file));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  const digest = hash.digest("hex").slice(0, 32);
  const cacheDir = pickCacheDir();
  const bundlePath = path.join(cacheDir, `${digest}.mjs`);
  if (existsSync(bundlePath)) return { bundlePath, cached: true, bundleMs: Date.now() - tStart };

  const tBundle = Date.now();
  const { rolldown } = await import(pathToFileURL(path.join(worker, "node_modules/rolldown/dist/index.mjs")).href);
  const tmpPath = path.join(cacheDir, `${digest}.${process.pid}.${Date.now()}.tmp.mjs`);
  try {
    const build = await rolldown({
      input: path.join(worker, "src/index.ts"),
      platform: "browser",
      external: [/^cloudflare:/, /^node:/],
      resolve: {
        extensions: [".ts", ".tsx", ".mts", ".js", ".mjs", ".json"],
      },
      onwarn(warning, warn) {
        if (warning.code === "CIRCULAR_DEPENDENCY") return;
        warn(warning);
      },
    });
    try {
      await build.write({ file: tmpPath, format: "esm", codeSplitting: false });
    } finally {
      await build.close();
    }
    renameSync(tmpPath, bundlePath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  return { bundlePath, cached: false, bundleMs: Date.now() - tBundle };
}

const cfg = readWorkerConfig(configPath);
const devVars = readDevVars(path.join(worker, ".dev.vars"));
const stateDir = process.env.PADSYNC_STATE_DIR
  ? path.resolve(process.env.PADSYNC_STATE_DIR)
  : path.join(worker, ".cloudflare/state/v3");
mkdirSync(stateDir, { recursive: true });

const { bundlePath, cached, bundleMs } = await ensureWorkerBundle();
const { Log, LogLevel, Miniflare } = await import(
  pathToFileURL(path.join(worker, "node_modules/miniflare/dist/src/index.js")).href
);

const bundleCode = readFileSync(bundlePath, "utf8");
const textBindings = {
  ALLOWED_GITHUB_LOGIN: cfg.allowedLogin,
  ALLOWED_ORIGINS: cfg.allowedOrigins,
  ...devVars,
  TEST_MULTI_ROOM: "1",
};
const env = {
  SYNC: { type: "durable-object", worker: cfg.name, exportName: "SyncRoom" },
  FILES: { type: "r2", name: "padsync-files" },
  ASSETS: { type: "assets" },
  ...Object.fromEntries(Object.entries(textBindings).map(([k, v]) => [k, { type: "text", value: String(v) }])),
};

const mf = new Miniflare({
  host: "127.0.0.1",
  port: PORT,
  resourcePersistencePath: stateDir,
  enableDevRegistry: false,
  logRequests: false,
  telemetry: { enabled: false },
  log: new Log(process.env.PADSYNC_WORKER_LOG === "1" ? LogLevel.INFO : LogLevel.WARN),
  workers: [
    {
      config: {
        name: cfg.name,
        compatibilityDate: cfg.compatibilityDate,
        ...(cfg.compatibilityFlags.length ? { compatibilityFlags: cfg.compatibilityFlags } : {}),
        manifest: {
          mainModule: "index.mjs",
          modules: {
            "index.mjs": { type: "esm", contents: bundleCode },
          },
        },
        exports: {
          SyncRoom: { type: "durable-object", storage: "sqlite" },
        },
        env,
        assets: {
          directory: outDir,
          hasUserWorker: true,
          htmlHandling: cfg.htmlHandling,
          notFoundHandling: cfg.notFoundHandling,
          runWorkerFirst: cfg.runWorkerFirst,
        },
      },
    },
  ],
});

let closing = null;
const stop = () => {
  if (closing) return;
  closing = mf.dispose().catch(() => {}).finally(() => process.exit(0));
};
if (process.send) process.on("disconnect", stop);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const readyUrl = await mf.ready;
const base = `http://127.0.0.1:${readyUrl.port}`;
const totalMs = Date.now() - tStart;
console.log(`Local Worker on ${base} (miniflare, bundle ${cached ? "hit" : "built"} ${bundleMs} ms, ready ${totalMs} ms)`);
process.send?.({ base });
