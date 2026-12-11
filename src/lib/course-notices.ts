import { useSyncExternalStore } from "react";
import { notifyMac } from "./mac-app";

export interface NoticeLink {
  label: string;
  href: string;
  /** Set when the link opens a notebook (so the native iPad app can intercept it). */
  notebookId?: string;
}

export interface CourseNotice {
  id: number;
  message: string;
  tone: "done" | "error";
  href?: string;
  action?: string;
  /** Multiple destinations (e.g. a week's Overview and Reference notebooks). */
  links?: NoticeLink[];
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

let notices: CourseNotice[] = [];
let noticeId = 0;

/** A notice on every screen; other background work (imports) uses it too. */
export function showNotice(n: Omit<CourseNotice, "id">) {
  notices = [...notices, { ...n, id: ++noticeId }].slice(-4);
  notify();
  notifyMac({
    kind: "notice",
    id: `notice-${noticeId}`,
    title: n.tone === "error" ? "Couldn't finish" : "Finished",
    body: n.message,
    path: n.href ?? n.links?.[0]?.href,
  });
}

export function dismissNotice(id: number) {
  notices = notices.filter((n) => n.id !== id);
  notify();
}

export const useCourseNotices = () => useSyncExternalStore(subscribe, () => notices, () => notices);
/** Current notices snapshot, exported for tests. */
export const currentNotices = (): readonly CourseNotice[] => notices;
/** Clears active notices, exported for tests. */
export function clearNotices() {
  notices = [];
  notify();
}
