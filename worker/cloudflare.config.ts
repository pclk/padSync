import { bindings, defineConfig, exports } from "cf/config";

// padSync's sync server: one Worker in front of one SyncRoom Durable Object per user
// (src/index.ts). Deploy with `cf deploy` from this folder, after `npm run build:static` at the
// repo root: the static frontend in ../out is the Vite build's public directory (vite.config.ts),
// so it ships as the Worker's static assets.
export default defineConfig({
  accountId: "33424dd5cb8d12734dcabbf9e7476d2b",
  worker: {
    name: "padsync-sync",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-11-20",
    // p.siew.dev is the app; sync.siew.dev is where the iPad app (PADSYNC_SYNC_HOST) opens its socket.
    domains: ["p.siew.dev", "sync.siew.dev"],
    workersDev: false,
    exports: {
      SyncRoom: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      SYNC: bindings.durableObject({ worker: "padsync-sync", exportName: "SyncRoom" }),
      // Shared with Vercel, which signs tickets and its own calls with it (src/server/auth.ts).
      SYNC_SECRET: bindings.secret(),
      // Signs the padsync_session cookie (src/api/router.ts) and the PDF part and download URLs (src/api/files.ts).
      SESSION_SECRET: bindings.secret(),
      ALLOWED_GITHUB_LOGIN: bindings.text("pclk"),
      // The padSync OAuth app on GitHub (its secret is GITHUB_CLIENT_SECRET).
      GITHUB_CLIENT_ID: bindings.text("Ov23liP4wopgh90eyAAy"),
      GITHUB_CLIENT_SECRET: bindings.secret(),
      // The frontend (npm run build:static → ../out).
      ASSETS: bindings.assets(),
      // Notebook PDFs (src/api/files.ts).
      FILES: bindings.r2({ name: "padsync-files" }),
      // Local development pages may open sockets too.
      ALLOWED_ORIGINS: bindings.text("http://localhost:3000"),
    },
    // The frontend is static files. The Worker runs first only for the API, the sync and admin
    // paths, and the old pages that redirect to / (src/index.ts); everything else is an asset.
    // /notebook serves notebook.html (auto-trailing-slash), whatever its query (?id=…).
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
      runWorkerFirst: ["/api/*", "/health", "/ws", "/bridge", "/sync", "/admin/*", "/internal/*", "/import", "/prompt"],
    },
    observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
  },
});
