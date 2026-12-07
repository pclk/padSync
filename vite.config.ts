import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { guidePlugin, offlinePlugin, themePlugin } from "./scripts/vite-plugins";

// `npm run build` writes the web app to out/: index.html, the hashed files under assets/, and
// public/. The Worker serves out/ as its static assets (worker/cloudflare.config.ts) and answers
// every screen's address with index.html. Tests use vitest.config.mts, not this file.
export default defineConfig({
  plugins: [react(), tailwindcss(), guidePlugin(), themePlugin(), offlinePlugin()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: { outDir: "out", emptyOutDir: true, sourcemap: true },
  server: { port: 3000, strictPort: true },
});
