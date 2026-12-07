// Inside the native iPad app (ios/), notebooks open in the native editor instead of the web one.
// The app injects `window.padsyncNative` and listens on the `padsync` message handler.

import { keepAwake } from "./mac-app";

interface MessageHandler { postMessage(message: unknown): void }

function handler(): MessageHandler | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { webkit?: { messageHandlers?: { padsync?: MessageHandler } } }).webkit?.messageHandlers?.padsync;
}

export function inNativeApp() {
  return !!handler();
}

/** Opens the notebook in the native editor. False outside the app, so the caller navigates as usual. */
export function openNotebookNative(id: string): boolean {
  const h = handler();
  if (!h) return false;
  h.postMessage({ type: "openNotebook", id });
  return true;
}

/** Tells the app the daily new-card limit: its iPhone reminders and badge count with it (CardReminders.swift). */
export function notifyCardsNewPerDay(limit: number) {
  handler()?.postMessage({ type: "cardsNewPerDay", value: limit });
}

/** The app fires this when a native notebook covers the web screens or uncovers them. */
export const NATIVE_COVER_EVENT = "padsync-native-cover";

/** A native notebook covers the web screens. The page still reports itself visible, but nobody sees it. */
export function nativeCovered() {
  return typeof window !== "undefined" && (window as { padsyncCovered?: boolean }).padsyncCovered === true;
}

/** Visible, and not under a native notebook: the web screens should sync and listen as if in front. */
export function pageShown() {
  return typeof document !== "undefined" && document.visibilityState === "visible" && !nativeCovered();
}

/**
 * The page should keep its sync socket open and keep listening for changes and replies: when it's
 * shown, and always inside the Mac app, which keeps its window working while it's out of sight
 * (src/lib/mac-app.ts). Visual work (drawing, follow animation) still goes by pageShown().
 */
export function pageAwake() {
  return pageShown() || keepAwake();
}

type Navigate = (path: string) => boolean;

/**
 * Lets the app move the page to another screen (its Cards button: /cards?notebook=…) the way a
 * link does, without loading the page again: a load starts the whole web app over (scripts, the
 * local store, sync) and shows a blank page meanwhile. The app falls back to a load when this
 * isn't there yet (WebScreen.swift). Returns the cleanup.
 */
export function exposeNativeNavigate(push: (path: string) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const w = window as { padsyncNavigate?: Navigate };
  const navigate: Navigate = (path) => {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return false;
    push(path);
    return true;
  };
  w.padsyncNavigate = navigate;
  return () => {
    if (w.padsyncNavigate === navigate) delete w.padsyncNavigate;
  };
}
