// Inside the Mac app (mac/), the web app runs in a WKWebView in the app's window. The app injects
// `window.padsyncMac` and listens on the `padsyncMac` message handler. Unlike the iPad app it adds no
// native screens: it keeps the page working while its window is out of sight, shows notifications
// and a Dock badge, and opens padsync:// links (docs/developer/06-mac-app.md). In a browser every function
// in this file does nothing, and the page behaves exactly as it always has.

interface MacHandler { postMessage(message: unknown): void }

interface MacWindow {
  padsyncMac?: { version?: number; awake?: boolean };
  /** The app's window is the one in front, with the keyboard (set by the app, with MAC_FOCUS_EVENT). */
  padsyncMacFocused?: boolean;
  webkit?: { messageHandlers?: { padsyncMac?: MacHandler } };
}

/** The app fires this when its window gains or loses focus, or is parked out of sight. */
export const MAC_FOCUS_EVENT = "padsync-mac-focus";

const win = (): MacWindow | undefined => (typeof window === "undefined" ? undefined : (window as MacWindow));
const handler = () => win()?.webkit?.messageHandlers?.padsyncMac;

/** Running inside the Mac app. */
export function inMacApp(): boolean {
  return !!handler() && !!win()?.padsyncMac;
}

/** The app keeps this page working while its window is out of sight: sync and the chat keep
 *  listening even though WebKit says the page is hidden (pageAwake below). */
export function keepAwake(): boolean {
  return inMacApp() && win()?.padsyncMac?.awake === true;
}

/** The Mac app fires this when it parks its window (out of sight) or brings it back. The name is
 *  the one the iPad's hybrid app used for the same signal; the Mac app sends it (WebController). */
export const COVER_EVENT = "padsync-native-cover";

/** The page is out of sight though WebKit says it's visible: the Mac app's parked window. */
export function pageCovered() {
  return typeof window !== "undefined" && (window as { padsyncCovered?: boolean }).padsyncCovered === true;
}

/** Visible, and not parked: the page should sync and listen as if in front. */
export function pageShown() {
  return typeof document !== "undefined" && document.visibilityState === "visible" && !pageCovered();
}

/**
 * The page should keep its sync socket open and keep listening for changes and replies: when it's
 * shown, and always inside the Mac app, which keeps its window working while it's out of sight.
 * Visual work (drawing, follow animation) still goes by pageShown().
 */
export function pageAwake() {
  return pageShown() || keepAwake();
}

type Navigate = (path: string) => boolean;

/**
 * Lets the Mac app move the page to another screen (a padsync:// link, Handoff) the way a link
 * does, without loading the page again; it falls back to a load when this isn't there yet
 * (WebController.swift). Returns the cleanup.
 */
export function exposeNavigate(push: (path: string) => void): () => void {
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

/** Someone is looking at this page and can type into it. Outside the app, the browser's own focus. */
export function windowFocused(): boolean {
  if (typeof document === "undefined") return false;
  const w = win();
  if (inMacApp() && typeof w?.padsyncMacFocused === "boolean") return w.padsyncMacFocused;
  return document.visibilityState === "visible" && (document.hasFocus?.() ?? true);
}

export function postToMac(message: { type: string } & Record<string, unknown>): boolean {
  const h = inMacApp() ? handler() : undefined;
  if (!h) return false;
  try {
    h.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

/** A finished reply; finished background work (course jobs, card drafts, imports: showNotice in
 *  course-jobs.ts); cards waiting for approval. */
export type MacNoticeKind = "reply" | "notice" | "cards";

export interface MacNotice {
  kind: MacNoticeKind;
  /** Stable for one event, so a repeat of it replaces the notification rather than adding another. */
  id: string;
  title: string;
  body: string;
  /** Where clicking it goes; none brings the window back as it was. */
  path?: string;
}

/** A path the page can open itself: on this site, never another one. */
export const safePath = (path: string | undefined) => (path && path.startsWith("/") && !path.startsWith("//") ? path : undefined);

/** Asks the app for a notification, but only when nobody is looking at the page: someone who is
 *  already sees the result. False when it wasn't sent (a browser, or the window is in front). */
export function notifyMac(notice: MacNotice): boolean {
  if (!inMacApp() || windowFocused()) return false;
  const body = notice.body.replace(/\s+/g, " ").trim();
  return postToMac({
    type: "notify",
    kind: notice.kind,
    id: notice.id,
    title: notice.title.slice(0, 120),
    body: body.length > 240 ? body.slice(0, 239) + "…" : body,
    ...(safePath(notice.path) ? { path: safePath(notice.path) } : {}),
  });
}

let lastBadge: number | null = null;
/** The Dock badge: the cards waiting for approval. Sent only when it changes. */
export function setMacBadge(count: number) {
  const n = Math.max(0, Math.floor(count));
  if (n === lastBadge || !inMacApp()) return;
  if (postToMac({ type: "badge", count: n })) lastBadge = n;
}

/** Calls `fn` whenever the app's window gains or loses focus, or is parked. Returns the cleanup. */
export function onMacFocus(fn: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(MAC_FOCUS_EVENT, fn);
  return () => window.removeEventListener(MAC_FOCUS_EVENT, fn);
}

/** For tests: forget the last badge sent. */
export function resetMacAppState() {
  lastBadge = null;
}

interface TurnLike { jobId: string; status: string; question: string; output: string; error: string | null }

const RUNNING = new Set(["uploading", "queued", "running"]);

/**
 * The replies that just finished, as notifications: turns last seen running (or queued) that are now
 * done or failed. `seen` remembers each turn's status between calls; a turn seen for the first time
 * only records its status, so opening a chat never announces its old replies. Cancelled turns were
 * stopped by someone, so they aren't announced either.
 */
export function finishedReplies(seen: Map<string, string>, turns: readonly TurnLike[], threadTitle: string): MacNotice[] {
  const out: MacNotice[] = [];
  for (const t of turns) {
    const before = seen.get(t.jobId);
    seen.set(t.jobId, t.status);
    if (!before || !RUNNING.has(before) || RUNNING.has(t.status)) continue;
    if (t.status === "done") {
      out.push({ kind: "reply", id: `reply-${t.jobId}`, title: threadTitle || "Reply ready", body: t.output.trim() || "The reply has files to look at." });
    } else if (t.status === "error") {
      out.push({ kind: "reply", id: `reply-${t.jobId}`, title: threadTitle || "Reply failed", body: `Failed: ${t.error || "the Mac couldn't answer"} (asked: ${t.question.trim()})` });
    }
  }
  return out;
}

/** The cards waiting for someone to approve, exclude or change them: the Dock badge's number. */
export function cardsWaiting(cards: readonly { data: { status?: string } }[]): number {
  return cards.filter((c) => c.data.status === "pending").length;
}

/** A notification when more cards are waiting than before (new proposals arrived), never when the
 *  number only went down or stayed. `before` is null the first time, which only sets the badge. */
export function cardsNotice(before: number | null, now: number): MacNotice | null {
  if (before === null || now <= before) return null;
  const added = now - before;
  return { kind: "cards", id: `cards-${now}`, title: "Cards to review", body: `${added} new card${added === 1 ? "" : "s"} waiting for approval (${now} in all).`, path: "/cards?tab=approve" };
}
