import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareRenderers } from "../scripts/build-ios-renderer.mjs";

const dirs: string[] = [];
async function renderer(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "renderer-test-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), text);
  }
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("the iPad renderer freshness check (PS-077)", () => {
  const built = { "renderer.js": "js", "renderer.css": "css", "index.html": "<html>", "fonts/KaTeX_Main-Regular.woff2": "font" };

  it("passes when the committed files match a fresh build, ignoring dotfiles", async () => {
    expect(await compareRenderers(await renderer(built), await renderer({ ...built, ".DS_Store": "x", "fonts/.DS_Store": "x" }))).toEqual([]);
  });

  it("names every changed, missing and extra file", async () => {
    const committed = await renderer({ "renderer.js": "old js", "renderer.css": "css", "index.html": "<html>", "stale.txt": "x" });
    expect(await compareRenderers(await renderer(built), committed)).toEqual(["missing: fonts/KaTeX_Main-Regular.woff2", "not built: stale.txt", "out of date: renderer.js"]);
  });
});
