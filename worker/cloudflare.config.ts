import { bindings, defineConfig, exports } from "cf/config";

// padSync's sync server: one Worker in front of one SyncRoom Durable Object per user
// (src/index.ts). Deploy with `cf deploy` from this folder.
export default defineConfig({
  accountId: "33424dd5cb8d12734dcabbf9e7476d2b",
  worker: {
    name: "padsync-sync",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-11-20",
    domains: ["sync.siew.dev"],
    workersDev: false,
    exports: {
      SyncRoom: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      SYNC: bindings.durableObject({ worker: "padsync-sync", exportName: "SyncRoom" }),
      // Shared with Vercel, which signs tickets and its own calls with it (src/server/auth.ts).
      SYNC_SECRET: bindings.secret(),
      ALLOWED_GITHUB_LOGIN: bindings.text("pclk"),
      // Local development pages may open sockets too.
      ALLOWED_ORIGINS: bindings.text("http://localhost:3000"),
    },
    observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
  },
});
