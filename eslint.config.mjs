import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// The same checks the project had under eslint-config-next, less the Next.js rules: TypeScript's
// recommended rules and React's hook rules.
export default defineConfig([
  ...tseslint.configs.recommended,
  reactHooks.configs.flat["recommended-latest"],
  // As eslint-config-next had it: unused names are worth a look, not a failed check.
  { rules: { "@typescript-eslint/no-unused-vars": "warn" } },
  globalIgnores([
    "out/**",
    "build/**",
    // The iPad app's generated bundles (scripts/build-ios-renderer.mjs) and Xcode output.
    "ios/PadSync/Renderer/**",
    "ios/build/**",
    // cf build output and generated binding types.
    "worker/.cloudflare/**",
    // Local build output that git ignores: Next's old dev cache, the Mac app's Xcode build, SwiftPM checkouts.
    ".next/**",
    "mac/build/**",
    "mac/MarkdownReader/**",
    "{ios,mac}/ChatReader/**",
    "**/.build/**",
  ]),
]);
