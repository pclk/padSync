"use client";

import dynamic from "next/dynamic";
import { Suspense, useEffect, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { exposeNativeNavigate } from "@/lib/native";

const noSubscribe = () => () => {};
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

// Every screen reads IndexedDB, so screens render only in the browser. The server sends a
// static shell, which the service worker caches for offline use.

const views = {
  library: dynamic(() => import("./Library"), { ssr: false }),
  notebook: dynamic(() => import("./NotebookEditor"), { ssr: false }),
  settings: dynamic(() => import("./SettingsView"), { ssr: false }),
  cards: dynamic(() => import("./cards/CardsView"), { ssr: false }),
  sources: dynamic(() => import("./sources/SourcesView"), { ssr: false }),
  "pencil-lab": dynamic(() => import("./PencilLab"), { ssr: false }),
  "pencil-test": dynamic(() => import("./PencilTestView"), { ssr: false }),
};
// Browser-only too: it reads its settings from localStorage, so server HTML would never match.
import { UpdatePrompt } from "./UpdatePrompt";
const SyncDebugOverlay = dynamic(() => import("./SyncDebugOverlay").then((m) => m.SyncDebugOverlay), { ssr: false });

export function ClientOnly({ view }: { view: keyof typeof views }) {
  const router = useRouter();
  // The iPad app opens screens through this rather than reloading the page (lib/native.ts).
  useEffect(() => exposeNativeNavigate((path) => router.push(path)), [router]);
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
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
    }
    navigator.storage?.persist?.().catch(() => {});
    // Brings this device's settings back if this browser lost them (a new address, Safari's
    // storage clean-up), and keeps the server copy up to date.
    void startDeviceSettings(deviceKind());
  }, []);
  const View = views[view];
  // Answered locally before any screen's first request.
  installGuestApi();
  return (
    <Suspense fallback={null}>
      <GuestBanner />
      <View />
      <CourseNotices />
      <SyncDebugOverlay />
      <UpdatePrompt />
    </Suspense>
  );
}

/** Says guest mode is on, everywhere, with the way out. After the first render, as the server's HTML can't know. */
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
