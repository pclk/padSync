/// <reference types="vite/client" />

// The developer guide, rendered at build time from docs/developer (vite.config.ts, guidePlugin).
declare module "virtual:padsync-guide" {
  const guide: Awaited<ReturnType<typeof import("./components/doc/guide").loadGuide>>;
  export default guide;
}
