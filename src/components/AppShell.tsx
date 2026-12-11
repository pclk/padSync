import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import { Outlet, useNavigate } from "react-router";
import { startSync } from "@/lib/sync";
import { deviceKind } from "@/lib/db";
import { startDeviceSettings } from "@/lib/device-settings";
import { installGuestApi, isGuest, setGuest } from "@/lib/guest";
import { useSyncDebug } from "@/lib/settings";
import { CourseNotices } from "./CourseNotices";
import { UpdatePrompt } from "./UpdatePrompt";
import { exposeNavigate, inMacApp } from "@/lib/mac-app";

// What every app screen shares (src/main.tsx): the services that run whatever screen is open, and
// the bars and overlays drawn over all of them. It stays mounted while you move between screens, so
// sync and the collectors start once per page load.

const SyncDebugOverlay = lazy(() => import("./SyncDebugOverlay").then((m) => ({ default: m.SyncDebugOverlay })));
const MacApp = lazy(() => import("./MacApp").then((m) => ({ default: m.MacApp })));
const noSubscribe = () => () => {};

export function AppShell() {
  const navigate = useNavigate();
  const [syncDebug] = useSyncDebug();
  // The Mac app opens screens through this rather than reloading the page (lib/mac-app.ts).
  useEffect(() => exposeNavigate((path) => void navigate(path)), [navigate]);
  useEffect(() => {
    // Guest mode (lib/guest.ts): padSync's API is answered in this browser, and nothing syncs.
    if (isGuest()) return installGuestApi();
    startSync();
    // Work on the Mac that outlives the screen that asked for it: course jobs (Update sources, the
    // pipeline) and the study record's readings are applied wherever you are. Loaded lazily so they
    // never pull heavy HTML/ink/pipeline code into the initial entry bundle.
    let cancelled = false;
    const startBackground = () => {
      if (cancelled) return;
      void import("@/lib/course-jobs").then((m) => !cancelled && m.startCourseJobs());
      void import("@/lib/concept-cards").then((m) => !cancelled && m.startConceptCardCollector());
      void import("@/lib/mistake-cards").then((m) => !cancelled && m.startMistakeDraftCollector());
      void import("@/lib/study").then((m) => !cancelled && m.startRecordCollector());
      if (inMacApp()) void import("@/lib/artifact-producer").then((m) => !cancelled && m.startArtifactProducer());
    };
    const idle = typeof requestIdleCallback === "function"
      ? requestIdleCallback(startBackground, { timeout: 1500 })
      : setTimeout(startBackground, 50);
    if ("serviceWorker" in navigator && import.meta.env.PROD) {
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
    }
    navigator.storage?.persist?.().catch(() => {});
    // Brings this device's settings back if this browser lost them (a new address, Safari's
    // storage clean-up), and keeps the server copy up to date.
    void startDeviceSettings(deviceKind());
    return () => {
      cancelled = true;
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(idle as number);
      else clearTimeout(idle as ReturnType<typeof setTimeout>);
    };
  }, []);
  // Answered locally before any screen's first request.
  installGuestApi();
  const mac = useSyncExternalStore(noSubscribe, inMacApp, () => false);
  return (
    <>
      <GuestBanner />
      <Outlet />
      <CourseNotices />
      {syncDebug && (
        <Suspense fallback={null}>
          <SyncDebugOverlay />
        </Suspense>
      )}
      <UpdatePrompt />
      {mac && !isGuest() && (
        <Suspense fallback={null}>
          <MacApp />
        </Suspense>
      )}
    </>
  );
}

/** Says guest mode is on, everywhere, with the way out. */
function GuestBanner() {
  const guest = useSyncExternalStore(noSubscribe, isGuest, () => false);
  if (!guest) return null;
  return (
    <div role="status" data-guest-banner className="fixed bottom-3 left-3 z-50 flex items-center gap-2 rounded-full bg-amber-100/95 py-1 pl-3 pr-1 text-xs font-medium text-amber-900 shadow-lift">
      Guest mode: kept in this browser only
      <button className="rounded-full px-2 py-1 hover:bg-amber-200" onClick={() => setGuest(false, "/settings")}>
        Leave
      </button>
    </div>
  );
}
