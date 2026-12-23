import { renderHtmlBody } from "./html-page";

// What a page's drop-down holds, taken out of the page to show in a card over it (FoldCard.tsx), with
// its pictures, maths and own drop-downs. The page itself never opens one in place: that would move
// the lines under it, and the ink with them (docs/native-app-plan.md §6.5). The iPad's PageFold.swift
// reads the same drop-down from the same HTML.

export interface PageFold {
  /** Its summary, as the page shows it. */
  title: string;
  /** What's behind it. */
  html: string;
  /** The classes its contents are styled by on the page: the drop-down's, and a block's around it. */
  className: string;
}

/** The contents of a drop-down on the page. */
export function foldOf(details: Element): PageFold | null {
  const summary = details.querySelector(":scope > summary");
  if (!summary) return null;
  const inner = details.cloneNode(true) as Element;
  inner.querySelector(":scope > summary")?.remove();
  const block = details.parentElement?.closest(".book, .problem, .recall, .predict");
  return {
    title: summary.innerHTML,
    html: inner.innerHTML,
    className: [...new Set([...details.classList, ...(block?.classList.contains("book") ? ["book"] : [])])].join(" "),
  };
}

/** The `n`th drop-down of a page's body, counted as the page's `<summary>`s are (nested ones too). */
export function foldAt(body: string, n: number): PageFold | null {
  const page = document.createElement("template");
  page.innerHTML = renderHtmlBody(body);
  const details = page.content.querySelectorAll("summary")[n]?.parentElement;
  return details?.tagName === "DETAILS" ? foldOf(details) : null;
}

/**
 * A page body with what the page keeps behind its drop-downs laid out open, for a PDF, which can't
 * open one: it follows the page it belongs to. Null when the page hides nothing (how a section was made
 * is about the page, not on it).
 */
export function openedFolds(body: string): string | null {
  const page = document.createElement("template");
  page.innerHTML = renderHtmlBody(body);
  const parts: string[] = [];
  for (const d of page.content.querySelectorAll("details:not([open])")) {
    if (d.matches(".made") || d.parentElement?.closest("details:not([open])")) continue;
    const fold = foldOf(d);
    if (!fold?.html.trim()) continue;
    const inner = document.createElement("template");
    inner.innerHTML = fold.html;
    for (const nested of inner.content.querySelectorAll("details")) nested.setAttribute("open", "");
    parts.push(`<section><h3>${fold.title}</h3><div class="${fold.className}">${inner.innerHTML}</div></section>`);
  }
  return parts.length ? `<h2>Behind this page's drop-downs</h2>${parts.join("")}` : null;
}
