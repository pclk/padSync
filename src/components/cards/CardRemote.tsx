"use client";

import { nanoid } from "nanoid";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { onRoomFrame, sendRoomFrame } from "@/lib/sync-socket";
import { Icon } from "../Icons";
import { CardText } from "./CardFace";
import { burst, FlyOff, haptic, SwipeCard, SwipeGlow, type Side } from "./Swipe";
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
      if (f.t !== "cards" || document.hidden) return;
      // A phone reviewing on its own asks whether a screen is showing Cards (useScreenNearby).
      if (f.kind === "probe" && displays.length) sendRoomFrame({ t: "cards", kind: "here", displayId });
      if (f.kind !== "find") return;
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
const sideOf = (o: Offered, a: "left" | "right"): Side | undefined => (o.labels[a] ? { label: o.labels[a], color: COLOR[toneOf(o, a)] } : undefined);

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
    if (dir) burst(dir > 0 ? "right" : "left", COLOR[toneOf(offer, action)]);
    else haptic(12);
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
    <main className="flex h-dvh select-none flex-col overflow-hidden bg-slate-50 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(0.75rem,env(safe-area-inset-top))]" data-swipe-root>
      <SwipeGlow />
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
        {leaving && (
          <FlyOff key={leaving.offer.token} dir={leaving.dir} dx={leaving.dx} dy={leaving.dy} done={() => setLeaving(null)}>
            <CardBody offer={leaving.offer} />
          </FlyOff>
        )}
        {offer ? (
          <SwipeCard key={offer.token} testId="remote-card" left={sideOf(offer, "left")} right={sideOf(offer, "right")} tap={offer.labels.tap ? () => send("tap") : undefined} choose={(side, dx, dy) => send(side, dx, dy)}>
            <CardBody offer={offer} />
          </SwipeCard>
        ) : idle && found && !leaving ? (
          <p className="grid h-full place-content-center px-6 text-center text-slate-500">Open <b>Review</b> or <b>Approve</b> in Cards on the Mac, or <b>Review proposals</b> under a chat&rsquo;s returned cards.</p>
        ) : idle && !found ? (
          <div className="grid h-full place-content-center gap-4 px-6 text-center text-slate-500">
            <p>No Mac or iPad is showing Cards right now.</p>
            <button className="btn btn-primary min-h-12" onClick={close}>Review on this phone</button>
          </div>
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

/**
 * On a phone reviewing by itself: whether a Mac or iPad has Cards open now, so it can offer to be
 * the remote. It asks every few seconds; asking doesn't make the screen switch to its large layout.
 */
export function useScreenNearby() {
  const [nearby, setNearby] = useState(false);
  useEffect(() => {
    let seen = 0;
    const off = onRoomFrame((f) => {
      if (f.t !== "cards" || f.kind !== "here") return;
      seen = Date.now();
      setNearby(true);
    });
    const ask = () => {
      if (document.hidden) return;
      if (Date.now() - seen > 7000) setNearby(false);
      sendRoomFrame({ t: "cards", kind: "probe" });
    };
    ask();
    const timer = setInterval(ask, 3000);
    document.addEventListener("visibilitychange", ask);
    return () => { clearInterval(timer); off(); document.removeEventListener("visibilitychange", ask); };
  }, []);
  return nearby;
}
