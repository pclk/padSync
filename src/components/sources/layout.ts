import { needsProcessing } from "@/lib/supplementary";
import type { SourceData } from "@/lib/types";

export type NarrowPane = "files" | "preview" | "panel";
export type SourcesTab = "chat" | "pages" | "orphans";

export interface DefaultTabOptions {
  panelParam: string | null;
  conceptsCount: number;
  sources: readonly { data: Pick<SourceData, "state" | "fingerprint" | "textbook" | "supplementary"> }[];
}

/**
 * Right panel default: open on Study pages whenever setup isn't finished (no approved concepts yet)
 * or there are unprocessed files waiting (new, changed, or failed); otherwise open on Chat.
 */
export function defaultSourcesTab({ panelParam, conceptsCount, sources }: DefaultTabOptions): SourcesTab {
  if (panelParam === "pages") return "pages";
  const hasUnprocessed = sources.some((s) => needsProcessing(s.data));
  return conceptsCount === 0 || hasUnprocessed ? "pages" : "chat";
}

export interface InitialPaneOptions {
  hasCourse: boolean;
  hasFile: boolean;
  panelParam: string | null;
}

/**
 * Which pane starts open below the wide breakpoint (< 1100px):
 * - A folder that isn't a course yet opens on the setup card ("preview").
 * - An explicit ?panel=pages link (e.g. from a job notice) opens the right panel.
 * - Otherwise open Files when no file is picked, or the file preview when one is.
 */
export function initialNarrowPane({ hasCourse, hasFile, panelParam }: InitialPaneOptions): NarrowPane {
  if (!hasCourse) return "preview";
  if (panelParam === "pages") return "panel";
  return hasFile ? "preview" : "files";
}

export interface VisiblePanesOptions {
  wide: boolean;
  hasCourse: boolean;
  leftOpen: boolean;
  rightOpen: boolean;
  narrowPane: NarrowPane;
}

/**
 * On wide screens both side panes toggle independently; on narrow screens only one side pane
 * can be active at a time so they never cancel each other out into an unreachable dead end.
 */
export function visiblePanes({ wide, hasCourse, leftOpen, rightOpen, narrowPane }: VisiblePanesOptions): { showLeft: boolean; showRight: boolean } {
  if (wide) return { showLeft: leftOpen, showRight: rightOpen && hasCourse };
  if (!hasCourse) return { showLeft: narrowPane === "files", showRight: false };
  return { showLeft: narrowPane === "files", showRight: narrowPane === "panel" };
}

/** Button label for the Process action: shows the exact queued count while a process job is in flight. */
export function processButtonLabel({
  todoCount,
  pickedCount,
  job,
}: {
  todoCount: number;
  pickedCount: number;
  job?: { kind: string; count?: number };
}): string {
  if (job?.kind === "process" && job.count !== undefined) {
    return `Process ${job.count} source${job.count === 1 ? "" : "s"}`;
  }
  if (pickedCount > 0) return `Process ${pickedCount} ticked`;
  if (todoCount > 0) return `Process ${todoCount} source${todoCount === 1 ? "" : "s"}`;
  return "Process sources";
}
