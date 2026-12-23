import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { guidePlugin, offlinePlugin, themePlugin } from "./scripts/vite-plugins";

// `npm run build` writes the web app to out/: index.html, the hashed files under assets/, and
// public/. The Worker serves out/ as its static assets (worker/cloudflare.config.ts) and answers
// every screen's address with index.html. Tests use vitest.config.mts, not this file.
/** The digest of the bundled page renderer (ios/PadSync/Renderer), as BlockRenderer.resourceDigest
 *  in the iPad app and ArtifactMaker in the Mac app compute it: a canonical artifact made by the same
 *  engine with the same renderer is this page's own layout (src/lib/artifacts.ts). */
function rendererDigest() {
  const root = fileURLToPath(new URL("./ios/PadSync/Renderer", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir)) { const p = path.join(dir, name); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
  try { walk(root); } catch { return "missing"; }
  const hash = createHash("sha256");
  for (const rel of files.map((f) => f.slice(root.length)).sort()) {
    hash.update(Buffer.concat([Buffer.from(rel, "utf8"), Buffer.from([0])]));
    hash.update(readFileSync(path.join(root, rel)));
    hash.update(Buffer.from([0]));
  }
  return hash.digest().subarray(0, 16).toString("hex");
}

const fastBuild = process.env.PADSYNC_FAST_BUILD === "1";

export default defineConfig({
  define: { __RENDERER_DIGEST__: JSON.stringify(rendererDigest()) },
  plugins: [react(), tailwindcss(), guidePlugin(), themePlugin(), offlinePlugin()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: { outDir: "out", emptyOutDir: true, sourcemap: !fastBuild, ...(fastBuild ? { minify: false } : {}) },
  server: { port: 3000, strictPort: true },
});
