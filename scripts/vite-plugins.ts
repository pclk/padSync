// The web app's build steps beyond Vite's own (vite.config.ts).
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Plugin } from "vite";
import { loadGuide } from "../src/components/doc/guide";
import { DARK_QUERY, THEME_COLORS, themeScript } from "../src/lib/theme";

const GUIDE_ID = "virtual:padsync-guide";
const GUIDE_DIR = path.resolve(import.meta.dirname, "../docs/developer");

/** The developer guide (/doc) as a module: docs/developer rendered at build time, so the browser
 *  only displays it. An unknown glossary term fails the build (guide.ts). In development, editing a
 *  chapter reloads the guide. */
export function guidePlugin(): Plugin {
  return {
    name: "padsync-guide",
    resolveId: (id) => (id === GUIDE_ID ? "\0" + GUIDE_ID : undefined),
    async load(id) {
      if (id !== "\0" + GUIDE_ID) return;
      this.addWatchFile(GUIDE_DIR);
      return `export default ${JSON.stringify(await loadGuide())};`;
    },
    configureServer(server) {
      server.watcher.add(GUIDE_DIR);
      server.watcher.on("change", (file) => {
        if (!file.startsWith(GUIDE_DIR)) return;
        const mod = server.moduleGraph.getModuleById("\0" + GUIDE_ID);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: "full-reload" });
      });
    },
  };
}

/** Fills index.html's theme placeholders from src/lib/theme.ts: the browser bar colours, and the
 *  script that sets data-theme before anything paints, so a dark-mode user never sees a white flash. */
export function themePlugin(): Plugin {
  return {
    name: "padsync-theme",
    transformIndexHtml: (html) =>
      html
        .replace("__PADSYNC_THEME_LIGHT__", THEME_COLORS.light)
        .replace("__PADSYNC_THEME_DARK__", THEME_COLORS.dark)
        .replace("__PADSYNC_DARK_QUERY__", DARK_QUERY)
        .replace("__PADSYNC_THEME_SCRIPT__", themeScript),
  };
}

/** The offline list (sw-assets.js, read by public/sw.js): every file the build emitted, including
 *  screens loaded on demand and the pdf.js worker, so the app can start and move between screens
 *  with no network. Each build gets its own cache name. */
export function offlineManifest(files: string[]) {
  const assets = files
    .filter((file) => file.startsWith("assets/") && !file.endsWith(".map"))
    .map((file) => "/" + file)
    .sort();
  if (!assets.some((file) => file.endsWith(".js"))) throw new Error("Missing offline app chunks");
  return `self.padSyncBuild = ${JSON.stringify({ cache: "padsync-build-" + randomUUID(), assets })};\n`;
}

/** Every screen's address other than "/" (src/main.tsx's routes; public/sw.js lists them too). */
export const SCREENS = ["mac-tools", "notebook", "cards", "sources", "settings", "review", "pencil-test", "pencil-lab", "doc"];

/** After the build: a copy of the page for each screen and for missing addresses, and the offline
 *  list. The Worker serves out/ as plain files (worker/cloudflare.config.ts), so /notebook is
 *  notebook.html and an unknown address gets 404.html (which sends you to the library); a missing
 *  hashed file still gets a 404 rather than a page. */
export function offlinePlugin(): Plugin {
  return {
    name: "padsync-offline",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const page = bundle["index.html"];
      if (page?.type !== "asset") throw new Error("Missing index.html");
      for (const name of [...SCREENS, "404"]) this.emitFile({ type: "asset", fileName: `${name}.html`, source: page.source });
      this.emitFile({ type: "asset", fileName: "sw-assets.js", source: offlineManifest(Object.keys(bundle)) });
    },
  };
}
