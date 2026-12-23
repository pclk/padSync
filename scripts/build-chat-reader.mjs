// XcodeGen runs this from ios/ and mac/. Keep chat out of the resource digest
// used for printed pages and bundle all fonts for offline answers.
import { cp } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { buildRendererStyles } from "./build-ios-renderer.mjs";

const root = path.join(import.meta.dirname, "../src/chat-reader");
const outDir = path.resolve("ChatReader");
await build({
  root, configFile: false, logLevel: "warn",
  build: {
    outDir, emptyOutDir: true, target: "safari17",
    lib: { entry: path.join(root, "main.ts"), formats: ["iife"], name: "ChatReader", fileName: () => "reader.js", cssFileName: "chat" },
  },
});
await buildRendererStyles(outDir);
await cp(path.join(root, "index.html"), path.join(outDir, "index.html"));
