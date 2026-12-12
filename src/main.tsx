import { lazy, StrictMode, Suspense, useEffect, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router";
import "./globals.css";
import { AppShell } from "@/components/AppShell";
import { ThemeSync } from "@/components/ThemeSync";

// The web app is a single page (index.html) that the Worker serves for every screen's address.
// Every screen reads the device's own database, so there is nothing to render on a server. Each
// screen's code loads when it is first opened. Addresses are the same as ever (/notebook?id=…,
// /cards?notebook=…), because the iPad app and old links open them directly.
// Using declarative BrowserRouter + React.lazy avoids pulling react-router's data-router runtime
// (loaders/actions/fetchers) into the initial entry bundle.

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

const lazyScreen = (load: () => Promise<ComponentType>) => lazy(async () => ({ default: await load() }));

const Library = lazyScreen(async () => (await import("@/components/Library")).default);
const NotebookEditor = lazyScreen(async () => (await import("@/components/NotebookEditor")).default);
const CardsView = lazyScreen(async () => (await import("@/components/cards/CardsView")).default);
const SourcesView = lazyScreen(async () => (await import("@/components/sources/SourcesView")).default);
const SettingsView = lazyScreen(async () => (await import("@/components/SettingsView")).default);
const ReviewView = lazyScreen(async () => (await import("@/components/ReviewView")).default);
const PencilLab = lazyScreen(async () => (await import("@/components/PencilLab")).default);
const PencilTestView = lazyScreen(async () => (await import("@/components/PencilTestView")).default);
const DocPage = lazyScreen(async () => (await import("@/components/doc/DocPage")).DocPage);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route element={<Root />}>
          {/* Sync, the device-settings backup and the job collectors run whichever screen is open. */}
          <Route element={<AppShell />}>
            <Route path="/" element={<Library />} />
            <Route path="/notebook" element={<NotebookEditor />} />
            <Route path="/cards" element={<CardsView />} />
            <Route path="/sources" element={<SourcesView />} />
            <Route path="/settings" element={<SettingsView />} />
            <Route path="/review" element={<ReviewView />} />
            <Route path="/pencil-lab" element={<PencilLab />} />
            <Route path="/pencil-test" element={<PencilTestView />} />
          </Route>
          {/* The developer guide reads no local data, so it starts none of the app's services. */}
          <Route path="/doc" element={<DocPage />} />
          {/* The retired /import and /prompt, and any address that isn't a screen. */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
