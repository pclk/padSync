import { StrictMode, Suspense, useEffect, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router";
import "./globals.css";
import { AppShell } from "@/components/AppShell";
import { ThemeSync } from "@/components/ThemeSync";
import { preloadInitialScreen, resolveScreenComponent, type ScreenSpec } from "@/lib/initial-route";

// The web app is a single page (index.html) that the Worker serves for every screen's address.
// Every screen reads the device's own database, so there is nothing to render on a server. Each
// screen's code loads when it is first opened. Addresses are the same as ever (/notebook?id=…,
// /cards?notebook=…), because the iPad app and old links open them directly.
// Using declarative BrowserRouter + preloading the initial screen avoids both react-router's
// data-router runtime bundle cost (createBrowserRouter loaders/actions/fetchers) and React 19's
// 300 ms Suspense fallback retry-commit throttle on initial mount.

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

function Root() {
  return (
    <>
      <ThemeSync />
      <ScrollToTop />
      <Suspense fallback={null}>
        <Outlet />
      </Suspense>
    </>
  );
}

/** A route whose screen is loaded on first use (the `screen("/…")` form is also checked by tests/offline-build.test.ts). */
const screen = (path: string, load: () => Promise<ComponentType>): ScreenSpec => ({ path, load });

function renderScreen(spec: ScreenSpec) {
  const Component = resolveScreenComponent(spec);
  return <Route key={spec.path} path={spec.path} element={<Component />} />;
}

const appScreens = [
  screen("/", async () => (await import("@/components/Library")).default),
  screen("/notebook", async () => (await import("@/components/NotebookEditor")).default),
  screen("/cards", async () => (await import("@/components/cards/CardsView")).default),
  screen("/sources", async () => (await import("@/components/sources/SourcesView")).default),
  screen("/settings", async () => (await import("@/components/SettingsView")).default),
  screen("/review", async () => (await import("@/components/ReviewView")).default),
  screen("/pencil-lab", async () => (await import("@/components/PencilLab")).default),
  screen("/pencil-test", async () => (await import("@/components/PencilTestView")).default),
];
const docScreen = screen("/doc", async () => (await import("@/components/doc/DocPage")).DocPage);

async function boot() {
  await preloadInitialScreen(window.location.pathname, [...appScreens, docScreen]);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BrowserRouter>
        <Routes>
          <Route element={<Root />}>
            {/* Sync, the device-settings backup and the job collectors run whichever screen is open. */}
            <Route element={<AppShell />}>{appScreens.map(renderScreen)}</Route>
            {/* The developer guide reads no local data, so it starts none of the app's services. */}
            {renderScreen(docScreen)}
            {/* The retired /import and /prompt, and any address that isn't a screen. */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </StrictMode>,
  );
}

void boot();
