// Which weeks a course run writes first (docs/course-generation-plan.md 3.1): the week being taught now and the
// ones coming up, in order, then the weeks already taught, most recent first (what's freshest is what
// the next exam and review lean on). Without dates, none: the Mac goes in week order.

import type { CourseData } from "./types";

const DAY = 86_400_000;

/** Weeks most urgent first, or undefined when the course has no dates. */
export function weekUrgency(course: Pick<CourseData, "weeks">, now = Date.now()): number[] | undefined {
  const dated = (course.weeks ?? []).filter((w) => w.from && /^\d{4}-\d{2}-\d{2}$/.test(w.from)).map((w) => ({ n: w.n, at: Date.parse(`${w.from}T00:00:00Z`) }));
  if (!dated.length) return undefined;
  // This week counts as coming up until it's over.
  const upcoming = dated.filter((w) => w.at + 7 * DAY > now).sort((a, b) => a.at - b.at);
  const past = dated.filter((w) => w.at + 7 * DAY <= now).sort((a, b) => b.at - a.at);
  return [...upcoming, ...past].map((w) => w.n);
}
