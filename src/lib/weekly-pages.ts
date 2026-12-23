/** Presentation only. The reference document ID ties the Lesson to its notes and history. */
export function weeklyPage(doc?: string) {
  const match = doc?.match(/^[^/]+\/w(\d+)\/(overview|reference)$/);
  if (!match) return;
  const week = Number(match[1]);
  const kind = match[2] as "overview" | "reference";
  return { week, kind, label: kind === "overview" ? "Overview" : "Lesson" };
}

export function studyTitle({ doc, title }: { doc?: string; title: string }) {
  const page = weeklyPage(doc);
  if (page?.kind !== "reference") return title;
  const parts = title.split(" · ");
  const when = page.week ? "Week " + page.week : "Unscheduled";
  if (parts[1] !== when + " Reference") return title;
  parts[1] = when + " " + page.label;
  return parts.join(" · ");
}
