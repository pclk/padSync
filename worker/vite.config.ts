import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The static frontend (`npm run build` at the repo root writes ../out) is this build's
// public directory, so it becomes the Worker's static assets (cloudflare.config.ts).
// PADSYNC_STATE_DIR (local runs only): where the local Durable Object and R2 keep their state, so a
// harness run can use a room of its own and throw it away (scripts/two-device/native-harness.mjs).
const stateDir = process.env.PADSYNC_STATE_DIR;
// Parallel previews otherwise race for the same first free inspector port (9229+).
// Interactive development keeps its debugger. Private test Workers don't need one.
export default defineConfig({
  publicDir: "../out",
  plugins: [cloudflare(stateDir ? { persistState: { path: stateDir }, inspectorPort: false } : {})],
});
