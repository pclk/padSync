"use client";

import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

// The swipe card shared by the phone remote (CardRemote) and review on the phone (PhoneCards), after
// Anki Card Studio: the card follows the finger with a stamp of the choice and that edge of the
// screen lit; let go past the line (or flick) and it flies off. Its page root carries
// `data-swipe-root` and renders <SwipeGlow /> once.

export interface Side { label: string; color: string }

/** A tick under the finger: vibrate where there is one, else Safari's switch haptic (iOS 17.4+). */
export function haptic(pattern: number | number[] = 12) {
  try {
    if (navigator.vibrate?.(pattern)) return;
  } catch {}
  try {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("switch", "");
    label.append(input);
    label.style.display = "none";
    document.body.append(label);
    label.click();
    label.remove();
  } catch {}
}

export function SwipeGlow() {
  return (
    <>
      <i className="remote-glow" data-side="left" aria-hidden />
      <i className="remote-glow" data-side="right" aria-hidden />
    </>
  );
}
const glowOf = (side: "left" | "right") => document.querySelector<HTMLElement>(`[data-swipe-root] .remote-glow[data-side="${side}"]`);

/** The side a card went flares and fades, with a tick. */
export function burst(side: "left" | "right", color: string) {
  haptic(side === "left" ? [10, 40, 10] : 14);
  const el = glowOf(side);
  if (!el) return;
  el.style.setProperty("--glow", color);
  el.style.opacity = "0";
  el.animate([{ opacity: 0.95 }, { opacity: 1, offset: 0.25 }, { opacity: 0 }], { duration: 900, easing: "ease-out" });
}

const CARD = "absolute inset-0 flex flex-col rounded-3xl border border-slate-200 bg-white p-5 shadow-lift";

/**
 * A card to drag sideways: past the line (or a quick flick) calls `choose`; a tap (not on a link or
 * control inside) calls `tap`, and holding a finger still on it calls `hold`. Steeper drags aren't swipes: with `scroll`, they scroll what's inside
 * (the children bring their own scrolling area).
 */
export function SwipeCard(p: { left?: Side; right?: Side; tap?(): void; hold?(): void; choose(side: "left" | "right", dx: number, dy: number): void; scroll?: boolean; testId?: string; children: ReactNode }) {
  const card = useRef<HTMLDivElement>(null);
  const stampRight = useRef<HTMLSpanElement>(null);
  const stampLeft = useRef<HTMLSpanElement>(null);
  const st = useRef<{ id: number; x: number; y: number; t: number; mode: "swipe" | "none" | null; dx: number; dy: number; armed: boolean } | null>(null);
  const holding = useRef<{ timer?: ReturnType<typeof setTimeout>; still: boolean; fired?: boolean }>({ still: false });
  const unhold = () => {
    clearTimeout(holding.current.timer);
    holding.current.still = false;
  };
  const held = () => {
    // Held still: that's the whole gesture, not the start of a tap or a swipe.
    if (!holding.current.still || !p.hold) return;
    unhold();
    holding.current.fired = true;
    st.current = null;
    haptic(20);
    p.hold();
  };
  const swipes = !!(p.left || p.right);
  const need = () => Math.max(70, (card.current?.offsetWidth ?? 300) * 0.28);
  const paint = (dx: number) => {
    const k = Math.min(1, Math.abs(dx) / need());
    if (card.current) card.current.style.transform = dx ? `translateX(${dx}px) rotate(${dx / 22}deg)` : "";
    for (const [el, on] of [[stampRight.current, dx > 0], [stampLeft.current, dx < 0]] as const) {
      if (!el) continue;
      el.style.opacity = on ? String(k) : "0";
      el.style.scale = String(0.8 + k * 0.35);
    }
    for (const [side, on] of [["right", dx > 0], ["left", dx < 0]] as const) {
      const g = glowOf(side);
      const s = p[side];
      if (!g || !s || g.getAnimations().length) continue;
      g.style.setProperty("--glow", s.color);
      g.style.opacity = on ? String(k * 0.9) : "0";
    }
  };
  const settle = () => {
    const el = card.current;
    if (!el) return;
    el.style.transition = "transform .28s cubic-bezier(.2,1.4,.4,1)";
    paint(0);
    setTimeout(() => { el.style.transition = ""; }, 300);
  };
  const stamp = (side: "left" | "right", ref: RefObject<HTMLSpanElement | null>) => p[side] && (
    <span ref={ref} className="swipe-stamp" data-side={side} style={{ color: p[side].color }} aria-hidden>{p[side].label}</span>
  );
  return (
    <div
      ref={card}
      data-testid={p.testId}
      className={`card-enter ${CARD} select-none [-webkit-touch-callout:none] ${p.scroll ? "touch-pan-y" : "touch-none"}`}
      // A browser's own long press (Android, Chrome) ends the touch early: take it as the hold.
      onContextMenu={p.hold ? (e) => { e.preventDefault(); held(); } : undefined}
      // Lifting the finger after a hold would click whatever the hold opened under it (a sheet's backdrop).
      onTouchEnd={(e) => {
        if (holding.current.fired) e.preventDefault();
        holding.current.fired = false;
      }}
      onPointerDown={(e) => {
        if (!e.isPrimary || st.current) return;
        st.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), mode: null, dx: 0, dy: 0, armed: false };
        if (p.hold) holding.current = { still: true, timer: setTimeout(held, 500) };
      }}
      onPointerMove={(e) => {
        const s = st.current;
        if (!s || e.pointerId !== s.id) return;
        s.dx = e.clientX - s.x;
        s.dy = e.clientY - s.y;
        if (!s.mode) {
          if (Math.hypot(s.dx, s.dy) < 9) return;
          unhold();
          // Up to 50° off horizontal is a swipe; steeper isn't (it scrolls, where the card does).
          s.mode = swipes && Math.atan2(Math.abs(s.dy), Math.abs(s.dx)) < (50 * Math.PI) / 180 ? "swipe" : "none";
          if (s.mode === "swipe") e.currentTarget.setPointerCapture(e.pointerId);
        }
        if (s.mode !== "swipe") return;
        const side = s.dx > 0 ? "right" : "left";
        if (!p[side]) return paint(0);
        paint(s.dx);
        // A tick as the card crosses the line, like a switch.
        const past = Math.abs(s.dx) > need();
        if (past && !s.armed) haptic(6);
        s.armed = past;
      }}
      onPointerUp={(e) => {
        unhold();
        const s = st.current;
        if (!s || e.pointerId !== s.id) return;
        st.current = null;
        const dt = performance.now() - s.t;
        if (!s.mode) {
          const control = e.target instanceof Element && e.target.closest("a, button, summary, input, textarea, select, label");
          if (dt < 400 && p.tap && !control) p.tap();
          return;
        }
        if (s.mode !== "swipe") return;
        const side = s.dx > 0 ? "right" : "left";
        const far = Math.abs(s.dx) > need();
        const fast = Math.abs(s.dx) > 40 && Math.abs(s.dx) / dt > 0.65;
        if (p[side] && (far || fast)) p.choose(side, s.dx, s.dy);
        else settle();
      }}
      onPointerCancel={() => {
        // Not the hold: a long press shows up as contextmenu right after, and still needs it.
        clearTimeout(holding.current.timer);
        // The page took the gesture (a vertical scroll): no swipe, no tap.
        st.current = null;
        settle();
      }}
    >
      {stamp("right", stampRight)}
      {stamp("left", stampLeft)}
      {p.children}
    </div>
  );
}

/** The card just chosen, flying off the way it went (`dir` ±1; 0 fades, for a tap) while the next comes in. */
export function FlyOff({ dir, dx, dy, done, children }: { dir: number; dx: number; dy: number; done(): void; children: ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  const finish = useRef(done);
  useLayoutEffect(() => { finish.current = done; });
  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const from = dx ? `translateX(${dx}px) rotate(${dx / 22}deg)` : "none";
    const frames = dir
      ? [{ transform: from, opacity: 1 }, { transform: `translate(${dir * 130}vw, ${dy * 1.5}px) rotate(${dir * 24}deg)`, opacity: 0 }]
      : [{ transform: from, opacity: 1 }, { transform: "scale(0.94)", opacity: 0 }];
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const a = node.animate(frames, { duration: still ? 120 : dir ? 300 : 200, easing: "cubic-bezier(.4,0,.9,.6)", fill: "forwards" });
    a.onfinish = () => finish.current();
    return () => a.cancel();
  }, [dir, dx, dy]);
  return (
    <div ref={el} aria-hidden className={`pointer-events-none z-10 overflow-hidden ${CARD}`}>
      {children}
    </div>
  );
}
