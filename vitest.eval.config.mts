import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests that ask real models (tests/eval), so they take minutes and use your Claude and Codex plans.
// Never part of `npm test`: node scripts/dialogue-eval.mjs starts them.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    pool: "forks",
    environment: "jsdom",
    globalSetup: ["tests/eval/room.mjs"],
    include: ["tests/eval/*.eval.ts"],
    testTimeout: 60 * 60_000,
    teardownTimeout: 30_000,
    disableConsoleIntercept: true,
  },
});
