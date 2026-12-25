import type { MisconceptionCheck, StudyData } from "./types";

// Delayed checks on corrected misconceptions (FT-027), the scheduling half (pure, used wherever a
// study record is written). A misconception closing schedules a fresh problem on the same
// reasoning three days later; reopening it before then dismisses the check. Keyed by the gap and
// when it was corrected, so two devices saving the same correction make one check.

export const DAY = 86_400_000;
export const FIRST_CHECK_DAYS = 3;
export const CONFIRM_DAYS = 14;
const ACTIVE = new Set<MisconceptionCheck["status"]>(["scheduled", "ready"]);

/** Whether a check still waits for its attempt: a recorded or dismissed one is over. */
export const isActive = (c: Pick<MisconceptionCheck, "status"> | undefined): c is MisconceptionCheck => !!c && ACTIVE.has(c.status);

export const checkId = (gapId: string, correctedAt: number) => `fu-${gapId}-${correctedAt}`;

/** The record after a write, with checks scheduled for misconceptions just corrected and dismissed for ones reopened. */
export function reconcileFollowUps(before: StudyData | null, after: StudyData, now: number): StudyData {
  let followUps = [...(after.followUps ?? [])];
  for (const g of after.gaps) {
    if (!g.misconception) continue;
    const was = before?.gaps.find((x) => x.id === g.id);
    if (g.closedAt && !was?.closedAt) {
      const id = checkId(g.id, g.closedAt);
      if (followUps.some((c) => c.id === id || (c.gapId === g.id && ACTIVE.has(c.status)))) continue;
      followUps.push({ id, gapId: g.id, gapText: g.text, correctedAt: g.closedAt, dueAt: g.closedAt + FIRST_CHECK_DAYS * DAY, intervalDays: FIRST_CHECK_DAYS, status: "scheduled", attempts: [] });
    } else if (!g.closedAt && was?.closedAt) {
      followUps = followUps.map((c) => (c.gapId === g.id && ACTIVE.has(c.status) ? { ...c, status: "dismissed" } : c));
    }
  }
  void now;
  return followUps.length || after.followUps ? { ...after, followUps: followUps.slice(-40) } : after;
}
