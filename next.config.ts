import type { NextConfig } from "next";
import { randomUUID } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";

// `npm run build` exports the frontend to out/, the Cloudflare Worker's static assets
// (worker/cloudflare.config.ts); the Worker serves the API. `next dev` refuses anything an export
// can't do. Export can't do partial prerendering, and every page is a client-only shell
// (ClientOnly), so cacheComponents and partialPrefetching are off.
const nextConfig: NextConfig = {
  output: "export",
  compiler: {
    async runAfterProductionCompile({ distDir, projectDir }) {
      // ClientOnly loads each screen dynamically. Its HTML alone cannot boot offline.
      const root = path.join(distDir, "static");
      const files = await readdir(root, { recursive: true, withFileTypes: true });
      const assets = files.filter(file => file.isFile() && !file.name.endsWith(".map"))
        .map(file => path.relative(root, path.join(file.parentPath, file.name)).split(path.sep).join("/"))
        // Content-addressed files may sit under static/immutable/. Keep that prefix in the URL.
        .filter(file => /^(?:immutable\/)?(?:chunks|media)\//.test(file))
        .map(file => "/_next/static/" + file).sort();
      if (!assets.some(file => file.endsWith(".js"))) throw new Error("Missing offline app chunks");
      const manifest = { cache: "padsync-build-" + randomUUID(), assets };
      await writeFile(path.join(projectDir, "public/sw-assets.js"), `self.padSyncBuild = ${JSON.stringify(manifest)};\n`);
    },
  },
  cacheComponents: false,
  // Old /import and /prompt links are redirected by the Worker (worker/src/index.ts): an export has no redirects.
  partialPrefetching: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
