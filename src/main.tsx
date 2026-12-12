import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Navigate, Outlet, ScrollRestoration } from "react-router";
import { RouterProvider } from "react-router/dom";
import "./globals.css";
import { AppShell } from "@/components/AppShell";
import { ThemeSync } from "@/components/ThemeSync";

// The web app is a single page (index.html) that the Worker serves for every screen's address.
// Every screen reads the device's own database, so there is nothing to render on a server. Each
// screen's code loads when it is first opened, and moving to a screen waits for its code rather than
// flashing a blank page. Addresses are the same as ever (/notebook?id=…, /cards?notebook=…), because
// the iPad app and old links open them directly.

function Root() {
  return (
    <>
      <ThemeSync />
      <ScrollRestoration />
      <Outlet />
    </>
  );
}

/** A route whose screen is loaded on first use. */
const screen = (path: string, load: () => Promise<ComponentType>) => ({ path, lazy: async () => ({ Component: await load() }) });

const router = createBrowserRouter([
  {
    element: <Root />,
    // Shown while the first screen's code loads: nothing, as the page is blank until then anyway.
    HydrateFallback: () => null,
    children: [
      {
        // Sync, the device-settings backup and the job collectors run whichever screen is open.
        element: <AppShell />,
        children: [
          screen("/", async () => (await import("@/components/Library")).default),
          screen("/notebook", async () => (await import("@/components/NotebookEditor")).default),
          screen("/cards", async () => (await import("@/components/cards/CardsView")).default),
          screen("/sources", async () => (await import("@/components/sources/SourcesView")).default),
          screen("/settings", async () => (await import("@/components/SettingsView")).default),
          screen("/review", async () => (await import("@/components/ReviewView")).default),
          screen("/pencil-lab", async () => (await import("@/components/PencilLab")).default),
          screen("/pencil-test", async () => (await import("@/components/PencilTestView")).default),
        ],
      },
      // The developer guide reads no local data, so it starts none of the app's services.
      screen("/doc", async () => (await import("@/components/doc/DocPage")).DocPage),
      // The retired /import and /prompt, and any address that isn't a screen.
      { path: "*", element: <Navigate to="/" replace /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
