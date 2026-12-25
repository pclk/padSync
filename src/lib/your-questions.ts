// "Your questions" on a generated page, live (course generation plan 2.2): the page carries a slot
// (`<div data-study-questions="C5.1">` with a hint as its fallback, bridge/pages.ts) and the renderer
// fills it from the concept's study record (src/lib/study.ts) when the page is shown, so a question
// asked in the Survey dialogue on any device appears without the page being made again.
//
// Principle 3: the slot never changes the page's height. A filled slot is one summary line in the
// fallback's room, and opens in the page like every other line (page-opening.ts). Without a record (the iPad's
// snapshot renderer, an exported page) the hint stays, at the same height.

import { sameWords } from "./study-file";
import type { StudyData } from "./types";

export interface SlotQuestion {
  text: string;
  answered: boolean;
}

/** The questions to show: open ones first (oldest first), then answered ones, at most `max`. */
export function questionsFor(d: StudyData | undefined, max = 12): SlotQuestion[] {
  if (!d) return [];
  const open = d.questions.filter((q) => !q.closedAt).sort((a, b) => a.at - b.at);
  const done = d.questions.filter((q) => q.closedAt).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  return [...open.map((q) => ({ text: q.text, answered: false })), ...done.map((q) => ({ text: q.text, answered: true }))].slice(0, max);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The slot's concepts, read from a page's HTML without a DOM (to know whether to look anything up). */
export function slotConcepts(html: string | undefined): string[] {
  return [...(html ?? "").matchAll(/data-study-questions="([^"]+)"/g)].map((m) => m[1]);
}

/**
 * Fills every question slot under `root` from `lookup` (concept → questions). A slot with none
 * gets its fallback back. Returns how many slots were filled.
 */
export function fillQuestionSlots(root: ParentNode, lookup: (concept: string) => SlotQuestion[] | undefined): number {
  let filled = 0;
  for (const el of root.querySelectorAll<HTMLElement>("[data-study-questions]")) {
    const concept = el.getAttribute("data-study-questions") ?? "";
    // The page's own fallback, kept the first time, so a slot can always go back to it.
    if (!el.hasAttribute("data-fallback")) el.setAttribute("data-fallback", el.innerHTML);
    const qs = lookup(concept) ?? [];
    const key = JSON.stringify(qs);
    if (el.getAttribute("data-filled") === key) {
      if (qs.length) filled++;
      continue;
    }
    if (!qs.length) {
      el.innerHTML = el.getAttribute("data-fallback") ?? "";
      el.removeAttribute("data-filled");
      el.style.height = "";
      el.style.overflow = "";
      continue;
    }
    // The fallback's height, held while filled (0 where nothing is laid out). The slot is a flow
    // root (bridge/pages.ts), so the hint's margins are inside it and the box is the whole room;
    // the fractional height, since offsetHeight rounds and the lines below would shift.
    const h = el.getAttribute("data-filled") === null ? el.getBoundingClientRect().height : parseFloat(el.style.height) || el.getBoundingClientRect().height;
    const open = qs.filter((q) => !q.answered).length;
    const answered = qs.length - open;
    const summary = `${qs.length} question${qs.length === 1 ? "" : "s"} you asked${open && answered ? ` · ${open} open, ${answered} answered` : !open ? " · all answered" : ""}`;
    el.innerHTML = `<details class="your-questions"><summary>${esc(summary)}</summary><ul>${qs.map((q) => `<li${q.answered ? ' class="answered"' : ""}>${q.answered ? "✓ " : ""}${esc(q.text)}</li>`).join("")}</ul></details>`;
    el.setAttribute("data-filled", key);
    if (h > 0) {
      el.style.height = `${h}px`;
      el.style.overflow = "visible";
      el.style.display = "flow-root";
    }
    filled++;
  }
  return filled;
}

/** The words of what's closed on a concept's record (and not open under another entry), for `markSettled`. */
export function settledItems(d: StudyData | undefined): Set<string> {
  const all = [...(d?.gaps ?? []), ...(d?.questions ?? [])];
  const out = new Set(all.filter((x) => x.closedAt).map((x) => sameWords(x.text)));
  for (const x of all) if (!x.closedAt) out.delete(sameWords(x.text));
  return out;
}

/**
 * The For-you block (bridge/pages.ts forYouNode) lists what was open when the Mac wrote it, and is
 * written again at most every few hours. Until then, what you've settled since is struck through,
 * and the block is dimmed once all of it is. Only attributes change, so nothing on the page moves.
 */
export function markSettled(root: ParentNode, settled: ReadonlySet<string> | undefined) {
  for (const block of root.querySelectorAll("aside.for-you[data-personal]")) {
    const items = [...block.querySelectorAll(".basis > li")];
    const done = items.filter((li) => {
      // Its text without "You thought:" or "You asked:" before it.
      const said = (li.textContent ?? "").slice(li.querySelector("b")?.textContent?.length ?? 0);
      const is = !!settled?.has(sameWords(said));
      li.toggleAttribute("data-settled", is);
      return is;
    });
    block.toggleAttribute("data-settled", items.length > 0 && done.length === items.length);
  }
}
