import type { ReactNode } from "react";
import { vi } from "vitest";

// Screens use React Router's links and hooks, which need a router around them. Tests render
// components on their own with react-dom/server, so each of those renders gets an in-memory router.
// Import react + react-router lazily inside the mock factory so pure Node/worker/bridge tests
// don't pay the module-graph cost of loading React and React Router in every worker.
vi.mock("react-dom/server", async (actual) => {
  const [server, { createElement }, { MemoryRouter }] = await Promise.all([
    actual<typeof import("react-dom/server")>(),
    import("react"),
    import("react-router"),
  ]);
  const routed = (node: ReactNode) => createElement(MemoryRouter, null, node);
  return {
    ...server,
    renderToStaticMarkup: (node: ReactNode, options?: Parameters<typeof server.renderToStaticMarkup>[1]) => server.renderToStaticMarkup(routed(node), options),
    renderToString: (node: ReactNode, options?: Parameters<typeof server.renderToString>[1]) => server.renderToString(routed(node), options),
  };
});
