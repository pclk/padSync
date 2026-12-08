import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import { Outlet, useNavigate } from "react-router";
import { exposeNativeNavigate } from "@/lib/native";
import { startSync } from "@/lib/sync";
import { deviceKind } from "@/lib/db";
import { startDeviceSettings } from "@/lib/device-settings";
import { installGuestApi, isGuest, setGuest } from "@/lib/guest";
import { startConceptCardCollector } from "@/lib/concept-cards";
import { startMistakeDraftCollector } from "@/lib/mistake-cards";
import { startCourseJobs } from "@/lib/course-jobs";
import { startRecordCollector } from "@/lib/study";
import { startCardsPerDayBridge } from "@/lib/settings";
import { CourseNotices } from "./CourseNotices";
import { UpdatePrompt } from "./UpdatePrompt";
import { MacApp } from "./MacApp";
import { inMacApp } from "@/lib/mac-app";
import { startArtifactProducer } from "@/lib/artifact-producer";

// What every app screen shares (src/main.tsx): the services that run whatever screen is open, and
// the bars and overlays drawn over all of them. It stays mounted while you move between screens, so
// sync and the collectors start once per page load.

const SyncDebugOverlay = lazy(() => import("./SyncDebugOverlay").then((m) => ({ default: m.SyncDebugOverlay })));
const noSubscribe = () => () => {};

export function AppShell() {
  const navigate = useNavigate();
  // The iPad app opens screens through this rather than reloading the page (lib/native.ts).
  useEffect(() => exposeNativeNavigate((path) => void navigate(path)), [navigate]);
  // The native app's reminders follow the daily new-card limit set here.
  useEffect(() => startCardsPerDayBridge(), []);
  useEffect(() => {
    // Guest mode (lib/guest.ts): padSync's API is answered in this browser, and nothing syncs.
    if (isGuest()) return installGuestApi();
    startSync();
    // Work on the Mac that outlives the screen that asked for it: course jobs (Update sources, the
    // pipeline) and the study record's readings are applied wherever you are.
    startCourseJobs();
    startConceptCardCollector();
    startMistakeDraftCollector();
    startRecordCollector();
    // In the Mac app: the canonical layouts of printed pages, for the iPad to draw (plan 4.3).
    startArtifactProducer();
    if ("serviceWorker" in navigator && import.meta.env.PROD) {
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
    }
    navigator.storage?.persist?.().catch(() => {});
    // Brings this device's settings back if this browser lost them (a new address, Safari's
    // storage clean-up), and keeps the server copy up to date.
    void startDeviceSettings(deviceKind());
  }, []);
  // Answered locally before any screen's first request.
  installGuestApi();
  const mac = useSyncExternalStore(noSubscribe, inMacApp, () => false);
  return (
    <Suspense fallback={null}>
      <GuestBanner />
      <Outlet />
      <CourseNotices />
      <SyncDebugOverlay />
      <UpdatePrompt />
      {mac && !isGuest() && <MacApp />}
    </Suspense>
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
