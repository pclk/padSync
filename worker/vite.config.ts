import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The static frontend (`npm run build:static` at the repo root writes ../out) is this build's
// public directory, so it becomes the Worker's static assets (cloudflare.config.ts).
export default defineConfig({ publicDir: "../out", plugins: [cloudflare()] });
