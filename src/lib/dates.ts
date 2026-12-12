/**
 * Dates and times as the interface writes them (owner's answer P-41): short and relative, the exact
 * time on hover, one format on every device. The Mac app's twin is `PadDate` in
 * mac/PadSyncMac/Design/PadQuiet.swift.
 */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

function toMs(at: string | number | Date) {
  return typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : at.getTime();
}

/** "Just now", "5 min ago", "3 hr ago", "Yesterday", "Dec 3", "Dec 3, 2025". */
export function shortDate(at: string | number | Date, now: number = Date.now()) {
  const t = toMs(at);
  const ago = Math.max(0, now - t);
  if (ago < MIN) return "Just now";
  if (ago < HOUR) return `${Math.floor(ago / MIN)} min ago`;
  if (ago < DAY) return `${Math.floor(ago / HOUR)} hr ago`;
  const d = new Date(t), today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) return "Yesterday";
  return d.toLocaleDateString(undefined, d.getFullYear() === today.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** The exact time, for a tooltip. */
export function exactDate(at: string | number | Date) {
  return new Date(toMs(at)).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });
}
