// Builds the iPad app's bundled block renderer (ios/renderer) into ios/PadSync/Renderer: the
// web's own section components, Tailwind CSS, KaTeX and highlight.js styles, no server needed.
//
// Its inputs are everything ios/renderer/main.tsx imports (SectionContent.tsx and StudyBlocks.tsx,
// and through them html-page.ts, markdown.ts, types.ts; study-file.ts, reading.ts, context.ts,
// section-span.ts, ...), src/globals.css, ios/renderer/index.html, and the katex and
// highlight.js packages. The output is committed, so after changing any of them:
//   npm run build:ios-renderer
// CI runs `npm run check:ios-renderer` (this script with --check), which builds into a temporary
// folder and fails if anything differs from what's committed. The build is deterministic for that:
// Tailwind's candidates are sorted, and only the font files the renderer uses are copied.
import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { build } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const committed = path.join(root, "ios/PadSync/Renderer");

/** Builds the renderer into `out` (emptied first). */
export async function buildRenderer(out) {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  await build({
    root,
    configFile: false,
    logLevel: "warn",
    resolve: { alias: { "@": path.join(root, "src") } },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      outDir: out,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: { entry: path.join(root, "ios/renderer/main.tsx"), formats: ["iife"], name: "padsyncRenderer", fileName: () => "renderer.js" },
      // "use client" means nothing in a bundle; every other warning still shows.
      rollupOptions: { onwarn: (warning, warn) => warning.code !== "MODULE_LEVEL_DIRECTIVE" && warn(warning) },
    },
  });

  await buildRendererStyles(out);
  await cp(path.join(root, "ios/renderer/index.html"), path.join(out, "index.html"));
}

/** Shared by the page renderer and the Mac Sources document viewer. */
export async function buildRendererStyles(out) {
  // Tailwind: only the classes the shared components use, on top of globals.css (theme, .paper,
  // prose). Sorted, so the file system's listing order never changes the CSS.
  const globals = path.join(root, "src/globals.css");
  const compiler = await compile(await readFile(globals, "utf8"), { base: path.dirname(globals), onDependency: () => {} });
  const scanner = new Scanner({ sources: [{ base: root, pattern: "src/components/{SectionContent,StudyBlocks}.tsx", negated: false }, { base: root, pattern: "ios/renderer/*.tsx", negated: false }] });
  const tailwind = compiler.build([...scanner.scan()].sort());

  const katexDir = path.join(root, "node_modules/katex/dist");
  const katex = await readFile(path.join(katexDir, "katex.min.css"), "utf8");
  const hljs = await readFile(path.join(root, "node_modules/highlight.js/styles/github.css"), "utf8");
  await writeFile(path.join(out, "renderer.css"), `${katex}\n${hljs}\n${tailwind}`);
  await cp(path.join(katexDir, "fonts"), path.join(out, "fonts"), { recursive: true, filter: (f) => !/\.(ttf|woff)$/.test(f) && !path.basename(f).startsWith(".") });
}

/** Relative paths of every file under `dir`, sorted; dotfiles (.DS_Store) aside. */
async function files(dir) {
  const out = [];
  async function walk(sub) {
    for (const entry of await readdir(path.join(dir, sub), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = path.join(sub, entry.name);
      if (entry.isDirectory()) await walk(rel);
      else out.push(rel.split(path.sep).join("/"));
    }
  }
  await walk("");
  return out.sort();
}

/** What differs between two built renderers: missing, extra and changed files. */
export async function compareRenderers(expected, actual) {
  const [want, have] = await Promise.all([files(expected), files(actual).catch(() => [])]);
  const problems = [];
  for (const f of want) if (!have.includes(f)) problems.push(`missing: ${f}`);
  for (const f of have) if (!want.includes(f)) problems.push(`not built: ${f}`);
  for (const f of want.filter((f) => have.includes(f))) {
    const [a, b] = await Promise.all([readFile(path.join(expected, f)), readFile(path.join(actual, f))]);
    if (!a.equals(b)) problems.push(`out of date: ${f}`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "padsync-ios-renderer-"));
    try {
      await buildRenderer(tmp);
      const problems = await compareRenderers(tmp, committed);
      if (problems.length) {
        console.error(`ios/PadSync/Renderer doesn't match its sources:\n  ${problems.join("\n  ")}\nRun "npm run build:ios-renderer" and commit ios/PadSync/Renderer/.`);
        process.exitCode = 1;
      } else console.log("ios/PadSync/Renderer is up to date");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  } else {
    await buildRenderer(committed);
    console.log("Built", path.relative(root, committed));
  }
}
