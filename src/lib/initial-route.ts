import { lazy, type ComponentType } from "react";

export interface ScreenSpec {
  path: string;
  load: () => Promise<ComponentType>;
  loaded?: ComponentType;
}

export function normalizeRoutePath(pathname: string): string {
  return pathname.replace(/\/+$/, "").toLowerCase() || "/";
}

export function matchInitialScreen<T extends { path: string }>(
  pathname: string,
  screens: readonly T[],
): T | undefined {
  const normalized = normalizeRoutePath(pathname);
  return (
    screens.find((screen) => normalizeRoutePath(screen.path) === normalized) ??
    screens.find((screen) => normalizeRoutePath(screen.path) === "/")
  );
}

export async function preloadInitialScreen(
  pathname: string,
  screens: readonly ScreenSpec[],
): Promise<ScreenSpec | undefined> {
  const matched = matchInitialScreen(pathname, screens);
  if (!matched) return undefined;
  if (!matched.loaded) {
    try {
      matched.loaded = await matched.load();
    } catch {
      // Leave loaded unset so resolveScreenComponent falls back to React.lazy
      // and normal Suspense/error handling runs after React mounts.
    }
  }
  return matched;
}

export function resolveScreenComponent(spec: ScreenSpec): ComponentType {
  if (spec.loaded) return spec.loaded;
  return lazy(async () => ({ default: await spec.load() }));
}
