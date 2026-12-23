import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Golden fixtures for the native app's Swift ports (docs/native-app-plan.md step 0.3): each
// tests/golden/*.golden.ts runs the TypeScript implementation on fixed inputs and writes what it
// produced to ios/Packages/*/Tests/*/Golden, where `swift test` replays it. Fixed clock, zone and
// randomness, so a run produces the same bytes. `npm run golden:update` rewrites them;
// `npm run check:golden` fails when the committed files are stale.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    pool: "forks",
    maxWorkers: 6,
    fsModuleCache: true,
    environment: "node",
    include: ["tests/golden/*.golden.ts"],
    testTimeout: 60_000,
    env: { TZ: "Asia/Singapore" },
  },
});
