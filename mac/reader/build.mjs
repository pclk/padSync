// Keep the Mac document viewer separate from the hashed iPad print renderer.
import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { buildRendererStyles, hashBuildInputs, restoreBuildCache, saveBuildCache, styleInputs } from "../../scripts/build-ios-renderer.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const outDir = fileURLToPath(new URL("../MarkdownReader", import.meta.url));
const required = ["reader.js", "tools.js", "renderer.css", "index.html", "page.html", "widget.html", "widget.js"];
const hash = await hashBuildInputs(
  [root + "main.ts", root + "tools.ts", root + "widget.ts"],
  [...styleInputs(), root + "build.mjs", root + "index.html", root + "page.html", root + "widget.html"],
);
const cached = await restoreBuildCache("md-reader", hash, outDir, required);
if (cached === "miss") {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    build({
      root, configFile: false,
      build: {
        outDir, emptyOutDir: false,
        lib: { entry: root + "main.ts", formats: ["iife"], name: "SourceReader", fileName: () => "reader.js", cssFileName: "source" },
      },
    }),
    // Pure file codecs shared with the browser. No server, storage, routing or UI.
    build({
      root, configFile: false,
      resolve: { alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) } },
      build: {
        outDir, emptyOutDir: false, target: "safari17",
        lib: { entry: root + "tools.ts", formats: ["iife"], name: "PadFiles", fileName: () => "tools.js" },
      },
    }),
    build({
      root, configFile: false,
      build: {
        outDir, emptyOutDir: false, target: "safari17",
        lib: { entry: root + "widget.ts", formats: ["iife"], name: "ChatWidget", fileName: () => "widget.js" },
      },
    }),
    buildRendererStyles(outDir),
    cp(root + "index.html", outDir + "/index.html"),
    cp(root + "page.html", outDir + "/page.html"),
    cp(root + "widget.html", outDir + "/widget.html"),
  ]);
  await saveBuildCache("md-reader", hash, outDir);
}
