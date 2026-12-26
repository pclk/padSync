// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, Component, createElement, Suspense, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  matchInitialScreen,
  normalizeRoutePath,
  preloadInitialScreen,
  resolveScreenComponent,
  type ScreenSpec,
} from "@/lib/initial-route";

const ALL_PATHS = [
  "/",
  "/notebook",
  "/cards",
  "/sources",
  "/settings",
  "/review",
  "/pencil-lab",
  "/pencil-test",
  "/doc",
] as const;

function makeScreens(paths: readonly string[] = ALL_PATHS): ScreenSpec[] {
  return paths.map((path) => ({
    path,
    load: vi.fn(async () => () => createElement("div", { "data-screen": path }, path)),
  }));
}

class ErrorBoundary extends Component<
  { fallback: ReactNode; children?: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

describe("normalizeRoutePath", () => {
  it("strips trailing slashes, lowercases, and maps empty to /", () => {
    expect(normalizeRoutePath("")).toBe("/");
    expect(normalizeRoutePath("/")).toBe("/");
    expect(normalizeRoutePath("///")).toBe("/");
    expect(normalizeRoutePath("/cards/")).toBe("/cards");
    expect(normalizeRoutePath("/cards///")).toBe("/cards");
    expect(normalizeRoutePath("/Settings")).toBe("/settings");
    expect(normalizeRoutePath("/Settings/")).toBe("/settings");
    expect(normalizeRoutePath("/Pencil-Lab/")).toBe("/pencil-lab");
  });
});

describe("matchInitialScreen", () => {
  it("matches every known route exactly after normalization", () => {
    const screens = makeScreens();
    for (const path of ALL_PATHS) {
      expect(matchInitialScreen(path, screens)?.path).toBe(path);
    }
    expect(matchInitialScreen("/cards/", screens)?.path).toBe("/cards");
    expect(matchInitialScreen("///", screens)?.path).toBe("/");
    expect(matchInitialScreen("/Settings", screens)?.path).toBe("/settings");
    expect(matchInitialScreen("/DOC/", screens)?.path).toBe("/doc");
  });

  it("matches deep-link pathnames independently of query/hash", () => {
    const screens = makeScreens();
    const url = new URL("https://p.siew.dev/notebook?id=abc123#page-2");
    expect(matchInitialScreen(url.pathname, screens)?.path).toBe("/notebook");
  });

  it("falls back to / for unknown and retired routes", () => {
    const screens = makeScreens();
    expect(matchInitialScreen("/import", screens)?.path).toBe("/");
    expect(matchInitialScreen("/prompt", screens)?.path).toBe("/");
    expect(matchInitialScreen("/unknown", screens)?.path).toBe("/");
    expect(matchInitialScreen("/unknown/nested/", screens)?.path).toBe("/");
  });
});

describe("preloadInitialScreen and resolveScreenComponent", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("commits the preloaded screen synchronously without rendering Suspense fallback and skips other loaders", async () => {
    const screens = makeScreens();
    const matched = await preloadInitialScreen("/cards/", screens);
    expect(matched?.path).toBe("/cards");
    expect(matched?.loaded).toBeTypeOf("function");

    for (const screen of screens) {
      if (screen.path === "/cards") {
        expect(screen.load).toHaveBeenCalledTimes(1);
      } else {
        expect(screen.load).not.toHaveBeenCalled();
      }
    }

    const fallbackRender = vi.fn(() => createElement("div", { "data-fallback": "true" }, "Loading"));
    function FallbackProbe() {
      return fallbackRender();
    }

    const Screen = resolveScreenComponent(matched!);
    expect(Screen).toBe(matched!.loaded);

    await act(async () => {
      root.render(
        createElement(
          Suspense,
          { fallback: createElement(FallbackProbe) },
          createElement(Screen),
        ),
      );
    });

    expect(fallbackRender).not.toHaveBeenCalled();
    expect(container.querySelector('[data-screen="/cards"]')?.textContent).toBe("/cards");
  });

  it("leaves loaded unset and falls back to React.lazy when preload fails", async () => {
    const error = new Error("chunk load failed");
    const failingLoad = vi.fn(async () => {
      throw error;
    });
    const screens: ScreenSpec[] = [
      { path: "/", load: vi.fn(async () => () => createElement("div", null, "Home")) },
      { path: "/settings", load: failingLoad },
    ];

    const matched = await preloadInitialScreen("/settings", screens);
    expect(matched?.path).toBe("/settings");
    expect(matched?.loaded).toBeUndefined();
    expect(failingLoad).toHaveBeenCalledTimes(1);

    const Screen = resolveScreenComponent(matched!);
    expect(Screen).not.toBe(matched!.loaded);
    expect((Screen as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.lazy"));

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => {
        root.render(
          createElement(
            ErrorBoundary,
            { fallback: createElement("div", { "data-error": "true" }, "Failed") },
            createElement(
              Suspense,
              { fallback: createElement("div", { "data-fallback": "true" }, "Loading") },
              createElement(Screen),
            ),
          ),
        );
      });
    } finally {
      consoleError.mockRestore();
    }

    expect(container.querySelector('[data-error="true"]')?.textContent).toBe("Failed");
    expect(failingLoad).toHaveBeenCalledTimes(2);
  });
});

describe("src/main.tsx boot order", () => {
  it("calls preloadInitialScreen before createRoot", () => {
    const source = readFileSync("src/main.tsx", "utf8");
    const preloadIndex = source.indexOf("preloadInitialScreen(");
    const createRootIndex = source.indexOf("createRoot(");
    expect(preloadIndex).toBeGreaterThan(-1);
    expect(createRootIndex).toBeGreaterThan(preloadIndex);
    expect(source).toContain("void boot()");
  });
});
