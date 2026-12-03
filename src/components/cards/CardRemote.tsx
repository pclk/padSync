"use client";

import { nanoid } from "nanoid";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { onRoomFrame, sendRoomFrame } from "@/lib/sync-socket";
import { Icon } from "../Icons";
import { CardText } from "./CardFace";
import { COLOR, dirOf, readOffer, toneOf, type Action, type Offer, type Offered } from "./remote";

export { promptSnippet, type Action, type Offer } from "./remote";

// The phone as a remote for the Mac (docs/cards.md, "On the iPhone"): the Mac shows the card large
// and offers each step to the phone, the phone swipes. Frames go through the sync room as "cards":
//   phone → find (every second while open)        Mac → offer {displayId, token, focused, ...Offer}
//   phone → act {token, action}                   Mac → end {token} once that step is gone
// A Mac page offers only while a phone has looked in the last few seconds, and only its topmost
// display (the proposal dialog over Review) answers. Each step's token acts once: a late or
// repeated swipe can't grade the next card.

// ── The Mac: is a phone here? ─────────────────────────────────────────────────────────────────

const PRESENT_MS = 3500;
let phoneSeen = 0;
let phoneHere = false;
const watchers = new Set<() => void>();
let unwatch: (() => void) | null = null;
function setHere(here: boolean) {
  if (here === phoneHere) return;
  phoneHere = here;
  for (const w of watchers) w();
}
function watchPhone(cb: () => void) {
  watchers.add(cb);
  if (!unwatch) {
    const off = onRoomFrame((f) => {
      if (f.t !== "cards" || f.kind !== "find" || document.hidden) return;
      phoneSeen = Date.now();
      setHere(true);
    });
    const timer = setInterval(() => setHere(Date.now() - phoneSeen < PRESENT_MS), 1000);
    unwatch = () => { off(); clearInterval(timer); };
  }
  return () => {
    watchers.delete(cb);
    if (!watchers.size) { unwatch?.(); unwatch = null; }
  };
}
/** Whether a phone remote is open in this account now (it looks for a display every second). */
export function usePhoneRemote() {
  return useSyncExternalStore(watchPhone, () => phoneHere, () => false);
}

export function RemoteStatus() {
  if (!usePhoneRemote()) return null;
  return (
    <span role="status" className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
      <span className="h-2 w-2 rounded-full bg-emerald-500" /> Phone remote connected
    </span>
  );
}

// ── The Mac: offering a step ─────────────────────────────────────────────────────────────────

// Stable across cards in this tab, distinct from another Mac or browser tab.
const displayId = nanoid();
const displays: { offer(): void }[] = [];
const reoffer = () => queueMicrotask(() => { if (phoneHere) displays.at(-1)?.offer(); });

/**
 * Offers this step to the phone while `offer` isn't null. A new `step` (or stage) is a new token;
 * a change to the offer's text is sent again under the same token. `act` gets the phone's choice.
 */
export function useCardDisplay(offer: Offer | null, step: string, act: (action: Action) => void) {
  usePhoneRemote();
  const current = useRef(offer);
  const handler = useRef(act);
  const resend = useRef(() => {});
  useLayoutEffect(() => {
    current.current = offer;
    handler.current = act;
  });
  const stage = offer?.stage;
  useLayoutEffect(() => {
    if (!stage) return;
    let token = nanoid();
    let used = false;
    let rearm: ReturnType<typeof setTimeout> | undefined;
    const self = {
      offer() {
        const o = current.current;
        if (used || !o || document.hidden || displays.at(-1) !== self) return;
        sendRoomFrame({ t: "cards", kind: "offer", displayId, token, focused: document.hasFocus(), ...o });
      },
    };
    displays.push(self);
    resend.current = () => { if (phoneHere) self.offer(); };
    const off = onRoomFrame((f) => {
      if (f.t !== "cards" || document.hidden || displays.at(-1) !== self) return;
      if (f.kind === "find") self.offer();
      const o = current.current;
      if (f.kind !== "act" || f.token !== token || used || !o || typeof f.action !== "string" || !Object.hasOwn(o.labels, f.action)) return;
      used = true;
      const action = f.action as Action;
      if (action !== "tap") flash(o, action);
      handler.current(action);
      // Normally the step moves on and this effect ends. If it doesn't (a save failed), offer it again.
      rearm = setTimeout(() => {
        token = nanoid();
        used = false;
        self.offer();
      }, 2000);
    });
    resend.current();
    return () => {
      off();
      clearTimeout(rearm);
      displays.splice(displays.indexOf(self), 1);
      resend.current = () => {};
      sendRoomFrame({ t: "cards", kind: "end", token });
      reoffer();
    };
  }, [stage, step]);
  const body = offer ? JSON.stringify(offer) : "";
  useEffect(() => resend.current(), [body]);
}

/** The Mac's answer to a swipe, big enough to see from the sofa: that side lights up under a stamp. */
function flash(o: Offer, action: Action) {
  const label = o.labels[action];
  if (!label) return;
  const dir = dirOf(action);
  const layer = document.createElement("div");
  layer.className = "remote-flash";
  layer.dataset.dir = dir > 0 ? "right" : dir < 0 ? "left" : "center";
  layer.setAttribute("aria-hidden", "true");
  layer.style.setProperty("--flash", COLOR[toneOf(o, action)]);
  const stamp = document.createElement("span");
  stamp.textContent = label;
  layer.append(stamp);
  document.body.append(layer);
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  layer.animate([{ opacity: 0 }, { opacity: 1, offset: 0.12 }, { opacity: 1, offset: 0.55 }, { opacity: 0 }], { duration: still ? 600 : 950, easing: "ease-out" }).onfinish = () => layer.remove();
  const tilt = `rotate(${dir * -8}deg)`;
  if (!still) stamp.animate([{ transform: `${tilt} scale(0.6)` }, { transform: `${tilt} scale(1.08)`, offset: 0.3 }, { transform: `${tilt} scale(1)` }], { duration: 950, easing: "cubic-bezier(.2,1.4,.4,1)" });
}

// ── The phone ────────────────────────────────────────────────────────────────────────────────

/** A tick under the finger: vibrate where there is one, else Safari's switch haptic (iOS 17.4+). */
function haptic(pattern: number | number[] = 12) {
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

/** Keeps the phone's screen on while the remote is open (it re-locks when the page comes back). */
function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let live = true;
    const get = async () => {
      if (document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (live) lock = next;
        else void next.release();
      } catch {}
    };
    void get();
    document.addEventListener("visibilitychange", get);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", get);
      void lock?.release().catch(() => {});
    };
  }, []);
}

type Leaving = { offer: Offered; dir: number; dx: number; dy: number };

export function CardRemote({ close }: { close(): void }) {
  const [offer, setOffer] = useState<Offered | null>(null);
  const [found, setFound] = useState(false);
  const [idle, setIdle] = useState(false);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  useWakeLock();
  useEffect(() => {
    let lastSeen = 0;
    let display: { id: string; focused: boolean } | null = null;
    const off = onRoomFrame((f) => {
      if (f.t !== "cards") return;
      if (f.kind === "end") setOffer((old) => (old?.token === f.token ? null : old));
      if (f.kind !== "offer" || typeof f.displayId !== "string") return;
      const focused = f.focused === true;
      // Stay with one display; move to another only if it has the focus and this one hasn't.
      if (display && display.id !== f.displayId && (!focused || display.focused)) return;
      const next = readOffer(f);
      if (!next) return;
      display = { id: f.displayId, focused };
      lastSeen = Date.now();
      setFound(true);
      setIdle(false);
      setOffer((old) => (old?.token === next.token && JSON.stringify(old) === JSON.stringify(next) ? old : next));
    });
    function find() {
      if (Date.now() - lastSeen > PRESENT_MS) {
        display = null;
        setFound(false);
        setOffer(null);
      }
      sendRoomFrame({ t: "cards", kind: "find" });
    }
    find();
    const timer = setInterval(find, 1000);
    return () => { clearInterval(timer); off(); };
  }, []);
  // Between two cards there's no step for a moment: only say so if it lasts.
  useEffect(() => {
    if (offer) return;
    const t = setTimeout(() => setIdle(true), 900);
    return () => clearTimeout(t);
  }, [offer]);

  const send = (action: Action, dx = 0, dy = 0) => {
    if (!offer || !Object.hasOwn(offer.labels, action)) return;
    sendRoomFrame({ t: "cards", kind: "act", token: offer.token, action });
    const dir = dirOf(action);
    haptic(dir < 0 ? [10, 40, 10] : 14);
    if (dir) burst(glowOf(dir > 0 ? "right" : "left"), COLOR[toneOf(offer, action)]);
    if (action !== "undo") setLeaving({ offer, dir, dx, dy });
    setOffer(null);
  };
  const l = offer?.labels ?? {};
  const h = offer?.hints ?? {};
  // Approving a removal is the one red choice.
  const danger = (a: Action) => a === "right" && !!offer && toneOf(offer, a) === "bad";
  const grade = (a: Action) => l[a] && (
    <button key={a} className={`btn min-h-14 flex-1 flex-col justify-center gap-0 ${a !== "right" ? "btn-secondary" : danger(a) ? "text-on-accent" : "btn-primary"} ${a === "again" ? "text-rose-700" : ""}`} style={danger(a) ? { background: COLOR.bad } : undefined} aria-label={h[a] ? `${l[a]}, ${h[a]}` : l[a]} onClick={() => send(a)}>
      <span className="font-semibold">{l[a]}</span>
      {h[a] && <span className="text-xs tabular-nums opacity-75">{h[a]}</span>}
    </button>
  );
  return (
    <main className="flex h-dvh select-none flex-col overflow-hidden bg-slate-50 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(0.75rem,env(safe-area-inset-top))]" data-remote>
      <i className="remote-glow" data-side="left" aria-hidden />
      <i className="remote-glow" data-side="right" aria-hidden />
      <header className="flex items-center gap-2">
        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${found ? "bg-emerald-500" : "animate-pulse bg-slate-300"}`} aria-hidden />
        <h1 className="font-semibold text-slate-900">{found ? "Mac connected" : "Looking for the Mac…"}</h1>
        <button className="btn btn-ghost ml-auto min-h-11" onClick={close}>Done</button>
      </header>
      <div className="mt-1 flex min-h-11 items-center gap-2">
        <p role="status" className="min-w-0 flex-1 truncate text-sm tabular-nums text-slate-500">{offer?.title ?? (found ? "" : "Open Cards on the Mac, signed in to the same account.")}</p>
        {l.undo && <button className="btn btn-secondary btn-sm min-h-10" onClick={() => send("undo")}><Icon name="undo" /> {l.undo}</button>}
      </div>
      <div className="relative my-3 min-h-0 flex-1">
        {leaving && <Ghost key={leaving.offer.token} leaving={leaving} done={() => setLeaving(null)} />}
        {offer ? (
          <SwipeCard key={offer.token} offer={offer} act={send} />
        ) : idle && found && !leaving ? (
          <p className="grid h-full place-content-center px-6 text-center text-slate-500">Open <b>Review</b> or <b>Approve</b> in Cards on the Mac, or <b>Review proposals</b> under a chat&rsquo;s returned cards.</p>
        ) : null}
      </div>
      <div className="flex min-h-14 gap-2">
        {offer?.stage === "answer" ? ["again", "left", "right", "easy"].map((a) => grade(a as Action))
          : l.left || l.right ? ["left", "right"].map((a) => grade(a as Action))
          : l.tap ? <button className="btn btn-primary min-h-14 flex-1 text-lg" onClick={() => send("tap")}>{l.tap}</button>
          : null}
      </div>
    </main>
  );
}

function CardBody({ offer }: { offer: Offered }) {
  const l = offer.labels;
  const h = offer.hints ?? {};
  const side = (a: "left" | "right") => l[a] && <span style={{ color: COLOR[toneOf(offer, a)] }}>{a === "left" ? "← " : ""}{l[a]}{h[a] ? ` ${h[a]}` : ""}{a === "right" ? " →" : ""}</span>;
  return (
    <>
      {offer.badge && (
        <span className="mb-3 inline-block self-start rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-on-accent" style={{ background: COLOR[offer.badge.tone] }}>{offer.badge.text}</span>
      )}
      <div className="remote-snippet min-h-0 flex-1 overflow-hidden">{offer.snippet ? <CardText text={offer.snippet} /> : null}</div>
      <p className="mt-3 flex shrink-0 justify-between gap-2 text-sm font-semibold">
        {l.left || l.right ? <>{side("left") || <span />}{side("right")}</> : l.tap ? <span className="w-full text-center text-slate-500">Tap: {l.tap}</span> : null}
      </p>
    </>
  );
}

/** The step as a card: drag it sideways (it follows the finger), let go past the line to choose; tap for "tap". */
function SwipeCard({ offer, act }: { offer: Offered; act(action: Action, dx: number, dy: number): void }) {
  const card = useRef<HTMLDivElement>(null);
  const stampRight = useRef<HTMLSpanElement>(null);
  const stampLeft = useRef<HTMLSpanElement>(null);
  const st = useRef<{ id: number; x: number; y: number; t: number; mode: "swipe" | "none" | null; dx: number; dy: number; armed: boolean } | null>(null);
  const swipes = !!(offer.labels.left || offer.labels.right);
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
      if (!g || g.getAnimations().length) continue;
      g.style.setProperty("--glow", COLOR[toneOf(offer, side)]);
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
  const stamp = (a: "left" | "right", ref: RefObject<HTMLSpanElement | null>) => offer.labels[a] && (
    <span ref={ref} className="swipe-stamp" data-side={a} style={{ color: COLOR[toneOf(offer, a)] }} aria-hidden>{offer.labels[a]}</span>
  );
  return (
    <div
      ref={card}
      data-testid="remote-card"
      className="card-enter absolute inset-0 flex touch-none flex-col rounded-3xl border border-slate-200 bg-white p-5 shadow-lift"
      onPointerDown={(e) => {
        if (!e.isPrimary || st.current) return;
        st.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), mode: null, dx: 0, dy: 0, armed: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const s = st.current;
        if (!s || e.pointerId !== s.id) return;
        s.dx = e.clientX - s.x;
        s.dy = e.clientY - s.y;
        if (!s.mode) {
          if (Math.hypot(s.dx, s.dy) < 9) return;
          // Up to 50° off horizontal is a swipe; steeper isn't anything.
          s.mode = swipes && Math.atan2(Math.abs(s.dy), Math.abs(s.dx)) < (50 * Math.PI) / 180 ? "swipe" : "none";
        }
        if (s.mode !== "swipe") return;
        const side = s.dx > 0 ? "right" : "left";
        if (!offer.labels[side]) return paint(0);
        paint(s.dx);
        // A tick as the card crosses the line, like a switch.
        const past = Math.abs(s.dx) > need();
        if (past && !s.armed) haptic(6);
        s.armed = past;
      }}
      onPointerUp={(e) => {
        const s = st.current;
        if (!s || e.pointerId !== s.id) return;
        st.current = null;
        const dt = performance.now() - s.t;
        if (!s.mode) {
          if (dt < 400 && offer.labels.tap) act("tap", 0, 0);
          return;
        }
        if (s.mode !== "swipe") return;
        const side = s.dx > 0 ? "right" : "left";
        const far = Math.abs(s.dx) > need();
        const fast = Math.abs(s.dx) > 40 && Math.abs(s.dx) / dt > 0.65;
        if (offer.labels[side] && (far || fast)) act(side, s.dx, s.dy);
        else settle();
      }}
      onPointerCancel={() => {
        st.current = null;
        settle();
      }}
    >
      {stamp("right", stampRight)}
      {stamp("left", stampLeft)}
      <CardBody offer={offer} />
    </div>
  );
}

/** The card just chosen, flying off the way it went (or fading, for a tap) while the next comes in. */
function Ghost({ leaving: { offer, dir, dx, dy }, done }: { leaving: Leaving; done(): void }) {
  const el = useRef<HTMLDivElement>(null);
  const finish = useRef(done);
  useLayoutEffect(() => { finish.current = done; });
  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const from = dir ? `translateX(${dx}px) rotate(${dx / 22}deg)` : "none";
    const frames = dir
      ? [{ transform: from, opacity: 1 }, { transform: `translate(${dir * 130}vw, ${dy * 1.5}px) rotate(${dir * 24}deg)`, opacity: 0 }]
      : [{ transform: from, opacity: 1 }, { transform: "scale(0.94)", opacity: 0 }];
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const a = node.animate(frames, { duration: still ? 120 : dir ? 300 : 200, easing: "cubic-bezier(.4,0,.9,.6)", fill: "forwards" });
    a.onfinish = () => finish.current();
    return () => a.cancel();
  }, [dir, dx, dy]);
  return (
    <div ref={el} aria-hidden className="pointer-events-none absolute inset-0 z-10 flex flex-col rounded-3xl border border-slate-200 bg-white p-5 shadow-lift">
      <CardBody offer={offer} />
    </div>
  );
}

const glowOf = (side: "left" | "right") => document.querySelector<HTMLElement>(`[data-remote] .remote-glow[data-side="${side}"]`);

/** The side the card went flares and fades. */
function burst(el: HTMLElement | null, color: string) {
  if (!el) return;
  el.style.setProperty("--glow", color);
  el.style.opacity = "0";
  el.animate([{ opacity: 0.95 }, { opacity: 1, offset: 0.25 }, { opacity: 0 }], { duration: 900, easing: "ease-out" });
}
