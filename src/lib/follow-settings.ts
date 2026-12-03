// How long a following Mac leaves the iPad alone after you scroll, click or type on its page: comfort,
// not cost, so it's a setting of this device (Settings → Notebook), not a Performance one.

export const FOLLOW_IDLE_KEY = "padsync.followIdleMs";
export const DEFAULT_FOLLOW_IDLE_MS = 2000;
export const FOLLOW_IDLE_CHOICES = [
  [1000, "1 s"],
  [2000, "2 s"],
  [5000, "5 s"],
  [15000, "15 s"],
] as const;

/** The setting now (read on each use, so a change in Settings applies without a reload). */
export function followIdleMs(): number {
  try {
    const v = JSON.parse(localStorage.getItem(FOLLOW_IDLE_KEY) ?? "null");
    return typeof v === "number" && v >= 500 && v <= 60_000 ? v : DEFAULT_FOLLOW_IDLE_MS;
  } catch {
    return DEFAULT_FOLLOW_IDLE_MS;
  }
}
