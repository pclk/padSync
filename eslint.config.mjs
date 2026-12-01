import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // The iPad app's generated bundles (scripts/build-ios-renderer.mjs) and Xcode output.
    "ios/PadSync/Renderer/**",
    "ios/build/**",
    // cf build output and generated binding types.
    "worker/.cloudflare/**",
  ]),
]);

export default eslintConfig;
