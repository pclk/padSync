"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GuideTerm } from "./guide";

const GAP = 8;
const MARGIN = 12;

/**
 * Tooltips for the guide's underlined terms (`.doc-term`, made by guide.ts markTerms). One listener
 * on the document for all of them: hover or keyboard focus shows a term's explanation, a tap toggles
 * it (touch has no hover), Escape or a tap elsewhere hides it. The tooltip sits above the term, or
 * below when there's no room, and stays inside the window.
 */
export function DocTerms({ terms }: { terms: Record<string, GuideTerm> }) {
  const [shown, setShown] = useState<{ el: HTMLElement; key: string } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; below: boolean } | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  // A touch shows the tooltip through `click`; the hover that iOS also fires mustn't toggle it back.
  const lastTouch = useRef(0);

  useEffect(() => {
    const termOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>(".doc-term") : null);
    const show = (el: HTMLElement) => {
      const key = el.dataset.term;
      if (key && terms[key]) setShown((s) => (s?.el === el ? s : { el, key }));
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = termOf(e.target);
      if (el) show(el);
    };
    const out = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = termOf(e.target);
      if (el && !el.contains(e.relatedTarget as Node | null)) setShown((s) => (s?.el === el && document.activeElement !== el ? null : s));
    };
    const down = (e: PointerEvent) => { if (e.pointerType === "touch") lastTouch.current = Date.now(); };
    const click = (e: MouseEvent) => {
      const el = termOf(e.target);
      if (!el) { setShown(null); return; }
      if (Date.now() - lastTouch.current < 800) setShown((s) => (s?.el === el ? null : { el, key: el.dataset.term! }));
      else show(el);
    };
    // A tap focuses the term before its click; the click decides, or it would show and hide at once.
    const focusIn = (e: FocusEvent) => { const el = termOf(e.target); if (el && Date.now() - lastTouch.current > 800) show(el); };
    const focusOut = (e: FocusEvent) => { if (termOf(e.target)) setShown(null); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setShown(null); };
    const hide = () => setShown(null);
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("pointerdown", down);
    document.addEventListener("click", click);
    document.addEventListener("focusin", focusIn);
    document.addEventListener("focusout", focusOut);
    document.addEventListener("keydown", key);
    addEventListener("scroll", hide, { passive: true });
    addEventListener("resize", hide);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("click", click);
      document.removeEventListener("focusin", focusIn);
      document.removeEventListener("focusout", focusOut);
      document.removeEventListener("keydown", key);
      removeEventListener("scroll", hide);
      removeEventListener("resize", hide);
    };
  }, [terms]);

  useLayoutEffect(() => {
    if (!shown || !tip.current) { setPos(null); return; }
    const r = shown.el.getBoundingClientRect();
    const box = tip.current.getBoundingClientRect();
    const left = Math.min(Math.max(MARGIN, r.left + r.width / 2 - box.width / 2), innerWidth - box.width - MARGIN);
    const below = r.top - box.height - GAP < MARGIN + 56;
    setPos({ left, top: below ? r.bottom + GAP : r.top - box.height - GAP, below });
  }, [shown]);

  if (!shown) return null;
  const t = terms[shown.key];
  return (
    <div
      ref={tip}
      role="tooltip"
      className="doc-tip"
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
      data-below={pos?.below ? "" : undefined}
    >
      <p className="doc-tip-term">{t.term}</p>
      <p>{t.tip}</p>
    </div>
  );
}
