import { expect, it } from "vitest";
import { offlineManifest } from "../scripts/vite-plugins";

it("lists every emitted asset, including the pdf.js worker, but not source maps or the page", () => {
  const script = offlineManifest(["index.html", "assets/library-a1.js", "assets/library-a1.js.map", "assets/pdf.worker.min-b2.mjs", "assets/index-c3.css", "sw.js"]);
  const build = JSON.parse(/^self\.padSyncBuild = ([^\n]*);\n$/.exec(script)![1]);
  expect(build.cache).toMatch(/^padsync-build-/);
  expect(build.assets).toEqual(["/assets/index-c3.css", "/assets/library-a1.js", "/assets/pdf.worker.min-b2.mjs"]);
});

it("refuses a build without its JavaScript", () => {
  expect(() => offlineManifest(["index.html", "assets/index.css"])).toThrow("Missing offline app chunks");
});

it("has a page and an offline entry for every screen the router knows", async () => {
  const { readFileSync } = await import("node:fs");
  const { SCREENS } = await import("../scripts/vite-plugins");
  const routes = [...readFileSync("src/main.tsx", "utf8").matchAll(/screen\("\/([a-z-]*)"/g)].map((m) => m[1]).filter(Boolean);
  expect([...routes].sort()).toEqual([...SCREENS].sort());
  const sw = /const SCREENS = (\[[^\]]*\])/.exec(readFileSync("public/sw.js", "utf8"))![1];
  expect([...JSON.parse(sw)].sort()).toEqual(["/", ...SCREENS.map((s) => "/" + s)].sort());
});
