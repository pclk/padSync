import { createElement, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";

// Screens use React Router's links and hooks, which need a router around them. Tests render
// components on their own with react-dom/server, so each of those renders gets an in-memory router.
vi.mock("react-dom/server", async (actual) => {
  const server = await actual<typeof import("react-dom/server")>();
  const routed = (node: ReactNode) => createElement(MemoryRouter, null, node);
  return {
    ...server,
    renderToStaticMarkup: (node: ReactNode, options?: Parameters<typeof server.renderToStaticMarkup>[1]) => server.renderToStaticMarkup(routed(node), options),
    renderToString: (node: ReactNode, options?: Parameters<typeof server.renderToString>[1]) => server.renderToString(routed(node), options),
  };
});
