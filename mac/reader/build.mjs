// Keep the Mac document viewer separate from the hashed iPad print renderer.
import { cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { buildRendererStyles } from "../../scripts/build-ios-renderer.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const outDir = fileURLToPath(new URL("../MarkdownReader", import.meta.url));
await build({
  root, configFile: false,
  build: {
    outDir, emptyOutDir: true,
    lib: { entry: root + "main.ts", formats: ["iife"], name: "SourceReader", fileName: () => "reader.js", cssFileName: "source" },
  },
});
await cp(root + "index.html", outDir + "/index.html");
await buildRendererStyles(outDir);
await cp(root + "page.html", outDir + "/page.html");
