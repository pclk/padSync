// After `next build` has exported out/: adds each screen's page data (the .txt files the router
// fetches when it moves between screens) to the service worker's manifest (out/sw-assets.js).
// The worker serves the pages from the build it installed, so it must serve their data from the
// same build: data from a newer deploy than the page makes Next load the whole page again.
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const out = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../out");
const manifestFile = path.join(out, "sw-assets.js");
const text = await readFile(manifestFile, "utf8");
const match = /^self\.padSyncBuild = (.*);\s*$/s.exec(text);
if (!match) throw new Error(`Unexpected ${manifestFile}`);
const manifest = JSON.parse(match[1]);

const files = await readdir(out, { recursive: true, withFileTypes: true });
const pages = files
  .filter((f) => f.isFile() && f.name.endsWith(".txt"))
  .map((f) => "/" + path.relative(out, path.join(f.parentPath, f.name)).split(path.sep).join("/"))
  // Not a screen anyone navigates to.
  .filter((f) => !f.startsWith("/_not-found"))
  .sort();
if (!pages.some((f) => f.startsWith("/cards"))) throw new Error("Missing the screens' page data in out/");
manifest.pages = pages;
await writeFile(manifestFile, `self.padSyncBuild = ${JSON.stringify(manifest)};\n`);
console.log(`sw-assets.js: ${pages.length} page data files`);
