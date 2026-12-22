import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: { maxWorkers: 4, environment: "node", include: ["tests/**/*.test.ts"], setupFiles: ["tests/setup/router.ts"], testTimeout: 20_000 },
});
