// A card the Mac's AI puts over the student's open page (bridge/harness.ts emit_page_callout, passed
// on by the room as an ephemeral `page_callout` frame, never stored). Like a revealed answer
// (page-taps.ts toggleDisclosure), it floats: it's appended to <body> with `position: fixed` beside
// the page's `[data-concept]` element, outside `.html-page`'s flow, so the page's height and
// everything written on it stay exactly where they were. Built from text and a fetched image only:
// no markup from the frame reaches the DOM.

export interface PageCalloutFrame {
  t: "page_callout";
  id: string;
  notebookId?: string;
  sectionId: string;
  conceptId: string;
  anchor: string;
  badgeText: string;
  /** A figure the AI made this turn: a result file of its chat job. */
  figure?: { jobId: string; path: string };
  at?: number;
}

const ID = /^[A-Za-z0-9_.:-]{1,100}$/;

/** The frame, checked; null when it isn't a page callout padSync would show. */
export function parsePageCallout(raw: unknown): PageCalloutFrame | null {
  const f = raw as Partial<PageCalloutFrame> | null;
  if (!f || f.t !== "page_callout") return null;
  if (![f.id, f.sectionId, f.conceptId, f.anchor].every((x) => typeof x === "string" && ID.test(x))) return null;
  if (typeof f.badgeText !== "string" || !f.badgeText.trim()) return null;
  const figure = f.figure && typeof f.figure.jobId === "string" && ID.test(f.figure.jobId) && typeof f.figure.path === "string" && /^visual\/[0-9a-f]{64}\.png$/.test(f.figure.path) ? { jobId: f.figure.jobId, path: f.figure.path } : undefined;
  return {
    t: "page_callout", id: f.id!, sectionId: f.sectionId!, conceptId: f.conceptId!, anchor: f.anchor!,
    badgeText: f.badgeText.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 140),
    ...(typeof f.notebookId === "string" && ID.test(f.notebookId) ? { notebookId: f.notebookId } : {}),
    ...(figure ? { figure } : {}),
  };
}

/** Where the card goes: the concept's element on the page, else its section, else nowhere in particular. */
export function calloutAnchor(doc: Document, f: Pick<PageCalloutFrame, "anchor" | "sectionId">): Element | null {
  const esc = (s: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&"));
  return doc.querySelector(`[data-concept="${esc(f.anchor)}"]`) ?? doc.getElementById(`section-${f.sectionId}`);
}

/** Loads a figure's PNG from its chat job as a data URL (the chat's result files), or null. */
export async function figureUrl(figure: { jobId: string; path: string }, get: typeof fetch = fetch): Promise<string | null> {
  const r = await get(`/api/jobs/${encodeURIComponent(figure.jobId)}`).catch(() => null);
  if (!r?.ok) return null;
  const job = ((await r.json().catch(() => ({}))) as { job?: { resultFiles?: { path: string; mime: string; base64?: string }[] } }).job;
  const f = job?.resultFiles?.find((x) => x.path === figure.path && x.mime === "image/png" && typeof x.base64 === "string");
  return f && /^[A-Za-z0-9+/=]+$/.test(f.base64!) ? `data:image/png;base64,${f.base64}` : null;
}

const open = new Map<string, { el: HTMLElement; stop: () => void }>();

/**
 * Shows the card (one per id; a new one for the same anchor replaces the old) and returns its
 * dismiss. It follows its anchor as the page scrolls, without ever being part of the page.
 */
export function showPageCallout(doc: Document, frame: PageCalloutFrame, o: { figure?: (f: { jobId: string; path: string }) => Promise<string | null> } = {}): () => void {
  for (const [id, c] of open) if (id === frame.id || c.el.dataset.anchor === frame.anchor) dismissPageCallout(id);
  const card = doc.createElement("div");
  card.setAttribute("data-page-callout", frame.id);
  card.dataset.anchor = frame.anchor;
  card.setAttribute("role", "note");
  card.style.cssText = "position:fixed;z-index:60;max-width:320px;padding:10px 12px 10px 12px;border-radius:12px;background:var(--surface,#fff);color:var(--fg,#0f172a);border:1px solid var(--border,#e2e8f0);box-shadow:0 8px 24px rgba(15,23,42,.18);font:14px/1.4 system-ui,sans-serif;pointer-events:auto";
  const text = doc.createElement("p");
  text.style.cssText = "margin:0 22px 0 0";
  text.textContent = frame.badgeText;
  const close = doc.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.style.cssText = "position:absolute;top:4px;right:6px;border:0;background:none;font-size:18px;line-height:1;cursor:pointer;color:inherit";
  card.append(text, close);
  doc.body.append(card);
  const place = () => {
    const a = calloutAnchor(doc, frame)?.getBoundingClientRect();
    const view = doc.defaultView;
    const w = view?.innerWidth ?? 1024;
    const width = card.offsetWidth || 320;
    if (!a) {
      card.style.top = "72px";
      card.style.left = `${Math.max(8, (w - width) / 2)}px`;
      return;
    }
    // Beside the anchor when there's room on the right, else just under its top.
    const right = a.right + 12 + width <= w;
    card.style.top = `${Math.max(8, a.top)}px`;
    card.style.left = `${right ? a.right + 12 : Math.max(8, Math.min(w - width - 8, a.left))}px`;
  };
  place();
  const view = doc.defaultView;
  let frameReq = 0;
  const onMove = () => {
    if (frameReq) return;
    frameReq = view?.requestAnimationFrame?.(() => ((frameReq = 0), place())) ?? 0;
  };
  view?.addEventListener("scroll", onMove, true);
  view?.addEventListener("resize", onMove);
  const stop = () => {
    view?.removeEventListener("scroll", onMove, true);
    view?.removeEventListener("resize", onMove);
    if (frameReq) view?.cancelAnimationFrame?.(frameReq);
  };
  open.set(frame.id, { el: card, stop });
  close.addEventListener("click", () => dismissPageCallout(frame.id));
  if (frame.figure && o.figure) {
    void o.figure(frame.figure).then((src) => {
      if (!src || !open.has(frame.id)) return;
      const img = doc.createElement("img");
      img.alt = frame.badgeText;
      img.src = src;
      img.style.cssText = "display:block;margin-top:8px;max-width:100%;border-radius:8px";
      card.append(img);
      place();
    });
  }
  return () => dismissPageCallout(frame.id);
}

export function dismissPageCallout(id: string) {
  const c = open.get(id);
  if (!c) return;
  c.stop();
  c.el.remove();
  open.delete(id);
}

/** Every card (leaving the notebook). */
export function dismissAllPageCallouts() {
  for (const id of [...open.keys()]) dismissPageCallout(id);
}
