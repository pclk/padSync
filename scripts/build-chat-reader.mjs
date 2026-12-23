// XcodeGen runs this from ios/ and mac/. Keep chat out of the resource digest
// used for printed pages and bundle all fonts for offline answers.
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { buildRendererStyles, hashBuildInputs, restoreBuildCache, saveBuildCache, styleInputs } from "./build-ios-renderer.mjs";

const root = path.join(import.meta.dirname, "../src/chat-reader");
const outDir = path.resolve("ChatReader");
const required = ["reader.js", "renderer.css", "index.html"];
const hash = await hashBuildInputs(
  [path.join(root, "main.ts")],
  [...styleInputs(), path.join(import.meta.dirname, "build-chat-reader.mjs"), path.join(root, "index.html")],
);
const cached = await restoreBuildCache("chat-reader", hash, outDir, required);
if (cached === "miss") {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    build({
      root, configFile: false, logLevel: "warn",
      build: {
        outDir, emptyOutDir: false, target: "safari17",
        lib: { entry: path.join(root, "main.ts"), formats: ["iife"], name: "ChatReader", fileName: () => "reader.js", cssFileName: "chat" },
      },
    }),
    buildRendererStyles(outDir),
    cp(path.join(root, "index.html"), path.join(outDir, "index.html")),
  ]);
  await saveBuildCache("chat-reader", hash, outDir);
}
