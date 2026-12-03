"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { lecternApi, lecternMedia, type LecternHost, type WatchTarget } from "@/lib/lectern";
import { activeCuts, atTime, autoRate, DEFAULT_EDIT, exampleTitle, fmt, keptWpm, skipRanges, Timeline } from "@/lib/lectern/edl";
import { PAUSE_LEVELS, pauseLevelAt, pauseRanges, setLocal, tighter, type LocalPause, type PauseSettings } from "@/lib/lectern/pauses";
import { localPauses, RATING_LABEL, ratings, resume, useLocalPauses, usePrefs, useRatings, useResume, type Prefs, type Rating } from "@/lib/lectern/progress";
import { buildLines, buildParagraphs, currentWord, type Line } from "@/lib/lectern/subtitles";
import type { CutCategory, Example, Source, SourceSummary } from "@/lib/lectern/types";
import { Icon, type IconName } from "../Icons";

// The Lecture tab's player: a recording from the Mac's library (through the bridge), with Lectern's live edits
// (cuts and pauses skipped, auto speed to a target wpm), karaoke subtitles, chapters, worked examples and the
// transcript. A port of ~/Repo/lectern/web/Player.tsx in padSync's look; the timing logic is the same.

const CATEGORY_LABEL: Record<CutCategory, string> = {
  "dead-time": "Before/after lecture", break: "Breaks", admin: "Admin & logistics", technical: "Technical hiccups",
  "off-topic": "Off-topic chat", "not-examinable": "Not examinable",
};
const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3];

export interface PlayRequest extends WatchTarget {
  /** Changes with every request, so asking for the same moment again seeks there again. */
  n: number;
}

interface Props {
  host: LecternHost;
  target: PlayRequest;
  /** The module's recordings in watch order, for previous and next. */
  order: SourceSummary[];
  onOpen: (t: WatchTarget) => void;
}

export function LecturePlayer(p: Props) {
  const [src, setSrc] = useState<{ key: string; data?: Source; error?: string } | null>(null);
  const key = `${p.target.module}/${p.target.id}`;
  useEffect(() => {
    let live = true;
    lecternApi.source(p.target.module, p.target.id).then(
      (data) => live && setSrc({ key, data }),
      (e: Error) => live && setSrc({ key, error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [key, p.target.module, p.target.id]);
  if (src?.key !== key) return <p className="p-6 text-center text-slate-500">Loading the lecture…</p>;
  if (src.error || !src.data) return <p className="p-6 text-center text-rose-700">Couldn&rsquo;t open {key}: {src.error}</p>;
  return <PlayerView {...p} key={key} src={src.data} />;
}

function PlayerView({ host, target, order, onOpen, src }: Props & { src: Source }) {
  const { module, id } = target;
  const [prefs, setPrefs] = usePrefs();
  const key = `${module}/${id}`;
  const [keepCuts, setKeepCuts] = useState<number[]>([]);
  const local = useLocalPauses(key);
  const updateLocal = useCallback((l: LocalPause[]) => localPauses.set(key, l), [key]);
  const pauseSettings = useMemo<PauseSettings>(() => ({ max: prefs.pauseMax, local }), [prefs.pauseMax, local]);
  const pauses = useMemo(() => pauseRanges(src, pauseSettings), [src, pauseSettings]);
  const edit = useMemo(() => ({ ...prefs.edit, keepCuts }), [prefs.edit, keepCuts]);
  const tl = useMemo(() => new Timeline(skipRanges(src, edit, pauses), src.duration), [src, edit, pauses]);
  // Auto speed comes from the default edit, so trimming more pauses shortens the lecture instead of slowing it.
  const baseTl = useMemo(() => new Timeline(skipRanges(src, DEFAULT_EDIT), src.duration), [src]);
  const rate = useMemo(() => (prefs.rateMode === "auto" ? autoRate(src.words, baseTl, prefs.targetWpm) : prefs.manualRate), [prefs.rateMode, prefs.targetWpm, prefs.manualRate, src.words, baseTl]);
  const lines = useMemo(() => buildLines(src.words), [src.words]);
  const quality = prefs.quality != null && src.tiers?.includes(prefs.quality) ? prefs.quality : undefined;

  const video = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const carry = useRef<{ t: number; play: boolean } | null>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [ended, setEnded] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [videoError, setVideoError] = useState("");
  const [toast, setToast] = useState("");
  const [focus, setFocus] = useState<Example | null>(() => src.examples.find((e) => e.id === target.example) ?? null);
  const [toRate, setToRate] = useState<Example | null>(null);
  const [again, setAgain] = useState<number | null>(null);
  const watched = !!useResume()[key]?.done;

  const idx = order.findIndex((s) => s.id === id);
  const prev = idx > 0 ? order[idx - 1] : undefined;
  const next = idx >= 0 ? order[idx + 1] : undefined;
  const go = useCallback((s: SourceSummary) => onOpen({ module, id: s.id }), [module, onOpen]);

  // What the frame loop reads, so it never restarts.
  const live = useRef({ tl, focus, stopAtEnd: prefs.stopAtExampleEnd, loop: prefs.loopExample, again });
  useLayoutEffect(() => {
    live.current = { tl, focus, stopAtEnd: prefs.stopAtExampleEnd, loop: prefs.loopExample, again };
  });

  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flash = useCallback((msg: string) => {
    clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => setToast(""), 1800);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const tryPlay = useCallback(() => {
    void video.current?.play().then(() => setBlocked(false), (e: Error) => {
      if (e.name === "NotAllowedError") setBlocked(true);
    });
  }, []);

  // A hidden tab keeps playing; leaving the notebook stops it with the unmount.
  const seek = useCallback((source: number) => {
    const v = video.current;
    if (!v || !Number.isFinite(source)) return;
    v.currentTime = live.current.tl.snap(Math.max(0, Math.min(source, src.duration)));
    setT(v.currentTime);
  }, [src.duration]);
  const seekVirtual = useCallback((virtual: number) => seek(live.current.tl.toSource(Math.max(0, virtual))), [seek]);
  const nudge = useCallback((dv: number) => seekVirtual(live.current.tl.toVirtual(video.current?.currentTime ?? 0) + dv), [seekVirtual]);
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) tryPlay();
    else v.pause();
  }, [tryPlay]);
  const playExample = useCallback((e: Example) => {
    setFocus(e);
    setToRate(null);
    seek(e.start);
    tryPlay();
  }, [seek, tryPlay]);

  // "Tighten here": trim pauses harder in the chapter being watched (±2 min without chapters), one level per press.
  const tightenHere = useCallback((loosen = false) => {
    const now = video.current?.currentTime ?? 0;
    if (loosen) {
      const left = local.filter((l) => !(now >= l.start && now < l.end));
      updateLocal(left);
      flash(left.length < local.length ? "Pauses here back to normal" : "No tightening here");
      return;
    }
    const ci = src.indexed ? atTime(src.chapters, now + 0.5) : -1;
    const [start, end, label] = ci >= 0
      ? [src.chapters[ci].start, src.chapters[ci + 1]?.start ?? src.duration, src.chapters[ci].title]
      : [Math.max(0, now - 120), Math.min(src.duration, now + 120), `around ${fmt(now)}`];
    const max = tighter(pauseLevelAt(pauseSettings, now));
    updateLocal(setLocal(local, { start, end, max, label }));
    if (!prefs.edit.skipPauses) setPrefs({ edit: { ...prefs.edit, skipPauses: true } });
    flash(`Pauses in “${label}” cut to ${max} s`);
  }, [local, updateLocal, flash, src, pauseSettings, prefs.edit, setPrefs]);

  // "Say that again": the current subtitle line (or the previous one, right after a line starts) at 1×.
  const sayAgain = useCallback(() => {
    const now = video.current?.currentTime ?? 0;
    const i = atTime(lines, now);
    if (i < 0) return;
    const line = now - lines[i].start < 1 && i > 0 ? lines[i - 1] : lines[i];
    setAgain(line.words[line.words.length - 1][1]);
    seek(line.start);
    tryPlay();
  }, [lines, seek, tryPlay]);

  // defaultPlaybackRate too: iOS resets playbackRate to it when playback (re)starts
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.defaultPlaybackRate = rate;
    v.playbackRate = again != null ? 1 : rate;
  }, [rate, ready, again]);

  // Frame loop: jump over skipped stretches, stop at the end of a linked example, publish the clock. A background
  // tab gets no animation frames while the audio plays on, so `timeupdate` runs the same check.
  useEffect(() => {
    const v = video.current!;
    let raf = 0;
    let last = -1;
    let aimed = -1;
    const check = () => {
      const { tl, focus, stopAtEnd, loop, again } = live.current;
      const ct = v.currentTime;
      if (!v.seeking && !v.paused) {
        const r = tl.skipAt(ct + 0.02);
        const end = focus ? tl.snap(focus.end) : 0;
        const exampleDone = focus != null && ((ct >= end && ct < end + 1.5 * Math.max(1, v.playbackRate)) || (r != null && ct < focus.end && r[1] >= focus.end));
        if (exampleDone && loop) {
          v.currentTime = tl.snap(focus.start);
          return;
        }
        if (exampleDone && stopAtEnd) {
          v.pause();
          setToRate(focus);
          setFocus(null);
          return;
        }
        if (r) {
          if (r[1] >= tl.duration - 0.05) {
            v.pause();
            v.currentTime = tl.duration;
            setEnded(true);
          } else {
            // landed short of where we sent it (Safari rounds to frames)? push past instead of seeking there forever
            v.currentTime = r[1] === aimed ? r[1] + 0.1 : r[1];
            aimed = r[1];
          }
        }
        if (again != null && ct >= again) setAgain(null);
      }
      if (Math.abs(ct - last) >= 0.04) {
        last = ct;
        setT(ct);
      }
    };
    const tick = () => {
      check();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    v.addEventListener("timeupdate", check);
    return () => {
      cancelAnimationFrame(raf);
      v.removeEventListener("timeupdate", check);
    };
  }, []);

  // Start: a quality switch carries the position over; else the link's moment or example, else where you left off.
  const onLoaded = () => {
    if (carry.current) {
      const { t: at, play } = carry.current;
      carry.current = null;
      seek(at);
      if (play) tryPlay();
      return;
    }
    const at = resume.get(key);
    const finished = at && tl.toVirtual(at.t) > tl.virtualDuration * 0.95;
    seek(target.t ?? focus?.start ?? (at && !finished ? at.t : 0));
    setReady(true);
    if (target.t != null || focus) tryPlay();
  };

  // Another link into this recording (a chip on the page) only moves the player.
  const handled = useRef(target.n);
  useEffect(() => {
    if (handled.current === target.n || !ready) return;
    handled.current = target.n;
    const e = src.examples.find((x) => x.id === target.example) ?? null;
    setFocus(e);
    setToRate(null);
    const to = target.t ?? e?.start;
    if (to != null) {
      seek(to);
      tryPlay();
    }
  }, [target, ready, src.examples, seek, tryPlay]);

  // Remember the position; mark watched when playback crosses 95%. Only a real move is saved, so an idle player
  // never overwrites progress made on another device.
  useEffect(() => {
    if (!ready) return;
    const v = video.current;
    const past = () => !!v && tl.toVirtual(v.currentTime) > tl.virtualDuration * 0.95;
    let saved = v?.currentTime ?? 0;
    let wasPast = past();
    const save = () => {
      if (!v || !v.currentTime || Math.abs(v.currentTime - saved) < 1) return;
      const now = past();
      resume.set(key, v.currentTime, now && !wasPast ? true : undefined);
      saved = v.currentTime;
      wasPast = now;
    };
    const timer = window.setInterval(save, 5000);
    window.addEventListener("pagehide", save);
    return () => {
      save();
      clearInterval(timer);
      window.removeEventListener("pagehide", save);
    };
  }, [ready, key, tl]);

  // Headphone and lock-screen controls.
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: src.title, artist: module, album: src.label });
    navigator.mediaSession.setActionHandler("seekbackward", () => nudge(-10));
    navigator.mediaSession.setActionHandler("seekforward", () => nudge(10));
    return () => {
      navigator.mediaSession.setActionHandler("seekbackward", null);
      navigator.mediaSession.setActionHandler("seekforward", null);
    };
  }, [src, module, nudge]);

  const setQuality = (q: number | null) => {
    const v = video.current;
    const nextQ = q != null && src.tiers?.includes(q) ? q : undefined;
    if (v && ready && nextQ !== quality) carry.current = { t: v.currentTime, play: !v.paused };
    setPrefs({ quality: q });
  };
  const pip = () => {
    const v = video.current as (HTMLVideoElement & { webkitSetPresentationMode?: (m: string) => void }) | null;
    if (!v) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture();
    else if (v.requestPictureInPicture) void v.requestPictureInPicture().catch(() => flash("Picture in picture isn't available here"));
    else if (v.webkitSetPresentationMode) v.webkitSetPresentationMode("picture-in-picture");
  };
  const fullscreen = () => {
    const v = video.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (box.current?.requestFullscreen) void box.current.requestFullscreen().catch(() => v?.webkitEnterFullscreen?.());
    else v?.webkitEnterFullscreen?.();
  };

  // Shortcuts only while focus is in the player: the notebook's own keys (P, H, E, L, T…) stay the tools.
  const onKey = (e: React.KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (e.metaKey || e.ctrlKey || e.altKey || el.closest("input:not([type=checkbox]):not([type=range]), select, textarea")) return;
    const k = e.key;
    if (k === " " || k === "k") toggle();
    else if (k === "j") nudge(-10);
    else if (k === "l") nudge(10);
    else if (k === "ArrowLeft") nudge(-5);
    else if (k === "ArrowRight") nudge(5);
    else if (k === "c") setPrefs({ subtitles: !prefs.subtitles });
    else if (k === "s") setPrefs({ edit: { ...prefs.edit, skipCuts: !prefs.edit.skipCuts } });
    else if (k === "p") setPrefs({ edit: { ...prefs.edit, skipPauses: !prefs.edit.skipPauses } });
    else if (k === "t") tightenHere();
    else if (k === "T") tightenHere(true);
    else if (k === "a") sayAgain();
    else return;
    e.preventDefault();
  };

  const chapterIdx = atTime(src.chapters, t + 0.5);
  const chapter = src.chapters[chapterIdx];
  const vNow = tl.toVirtual(t);
  const remaining = (tl.virtualDuration - vNow) / rate;
  const tightened = local.some((l) => t >= l.start && t < l.end);

  return (
    <div className="flex min-h-0 flex-1 flex-col outline-none" tabIndex={-1} onKeyDown={onKey}>
      <div className="shrink-0 px-3 pb-2 pt-1">
        <p className="truncate text-[11px] font-medium uppercase tracking-wider text-slate-400">
          {module} · {src.label}
        </p>
        <h2 className="truncate text-[15px] font-semibold leading-snug text-slate-900" title={src.title}>{src.title}</h2>
        {chapter && <p className="truncate text-xs text-slate-500">{chapter.title}</p>}
      </div>

      <div ref={box} className="relative shrink-0 overflow-hidden bg-black [container-type:inline-size]" onDoubleClick={fullscreen}>
        <video
          ref={video}
          src={lecternMedia(host, module, id, quality)}
          preload="auto"
          playsInline
          onClick={toggle}
          className="aspect-video w-full"
          onLoadedMetadata={onLoaded}
          onPlay={() => {
            setPlaying(true);
            setEnded(false);
          }}
          onPause={() => setPlaying(false)}
          onError={(e) => {
            const err = e.currentTarget.error;
            setVideoError(err?.code === 4 ? "This recording's video is missing or can't be played." : `The video stopped loading (${err?.message || "network error"}).`);
          }}
          onCanPlay={() => setVideoError("")}
          onEnded={() => setEnded(true)}
          onSeeking={(e) => {
            if (e.currentTarget.currentTime < src.duration - 0.5) setEnded(false);
          }}
        />
        {prefs.subtitles && <Subtitles lines={lines} t={t} karaoke={prefs.karaoke} />}
        {((!playing && ready && !ended && !toRate) || blocked) && (
          <button
            onClick={toggle}
            aria-label="Play"
            className="absolute inset-0 m-auto flex size-16 items-center justify-center rounded-full bg-white/90 text-2xl text-slate-900 shadow-lift backdrop-blur transition hover:scale-105"
          >
            <Icon name="play" fill="currentColor" className="ml-1" />
          </button>
        )}
        {focus && (
          <Banner>
            <span className="min-w-0 flex-1 truncate">
              <b>{focus.ref ?? "Example"}</b> {exampleTitle(focus)}
            </span>
            <OverlayButton on={prefs.loopExample} label="Loop this example" onClick={() => setPrefs({ loopExample: !prefs.loopExample })}>
              <Icon name="repeat" />
            </OverlayButton>
            <OverlayButton label="Keep playing past this example" onClick={() => setFocus(null)}>
              <Icon name="x" />
            </OverlayButton>
          </Banner>
        )}
        {toRate && !focus && (
          <Banner>
            <span className="min-w-0 flex-1 truncate">How did <b>{toRate.ref ?? "this example"}</b> go?</span>
            {(Object.keys(RATING_LABEL) as Rating[]).map((r) => (
              <button key={r} className="rounded-md bg-on-accent/15 px-2 py-1 text-xs font-medium hover:bg-on-accent/25" onClick={() => {
                ratings.set(`${key}/${toRate.id}`, r);
                setToRate(null);
                flash(RATING_LABEL[r]);
              }}>
                {RATING_LABEL[r]}
              </button>
            ))}
            <OverlayButton label="Don't rate" onClick={() => setToRate(null)}>
              <Icon name="x" />
            </OverlayButton>
          </Banner>
        )}
        {ended && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 p-4 text-center text-on-accent">
            {next ? (
              <>
                <p className="text-xs uppercase tracking-wider text-on-accent/60">Up next</p>
                <p className="font-semibold">{next.label} · {next.title}</p>
              </>
            ) : (
              <p className="font-semibold">End of the module&rsquo;s last recording</p>
            )}
            <div className="flex gap-2">
              {next && <button className="btn btn-primary" onClick={() => go(next)}><Icon name="play" fill="currentColor" />Play next</button>}
              <button className="btn bg-on-accent/15 text-on-accent hover:bg-on-accent/25" onClick={() => { seek(0); tryPlay(); }}><Icon name="back10" />Replay</button>
            </div>
          </div>
        )}
        {videoError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/85 p-4 text-center text-sm text-on-accent">
            <p>{videoError}</p>
            <p className="text-xs text-on-accent/60">Is the bridge still running on your Mac? Chapters and the transcript still work.</p>
            <button className="btn bg-on-accent/15 text-on-accent hover:bg-on-accent/25" onClick={() => { setVideoError(""); video.current?.load(); }}>Try again</button>
          </div>
        )}
        {toast && <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full bg-black/75 px-3 py-1.5 text-xs text-on-accent">{toast}</div>}
      </div>

      <SeekBar src={src} tl={tl} t={t} onSeek={seek} />

      <div className="flex shrink-0 items-center gap-1 px-2 pb-1">
        <CtrlButton icon={playing ? "pause" : "play"} label={playing ? "Pause (space)" : "Play (space)"} onClick={toggle} big filled />
        <CtrlButton icon="back10" label="Back 10 s (j)" onClick={() => nudge(-10)} />
        <CtrlButton icon="forward10" label="Forward 10 s (l)" onClick={() => nudge(10)} />
        <span className="ml-1 min-w-0 flex-1 truncate text-xs tabular-nums text-slate-600" title={`Recording time ${fmt(t)} / ${fmt(src.duration)}`}>
          <span className="font-medium text-slate-800">{fmt(vNow)}</span> / {fmt(tl.virtualDuration)}
          <span className="text-slate-400"> · {fmt(remaining)} left</span>
        </span>
        <select
          aria-label="Speed"
          title="Speed: Auto keeps speech at your target words per minute"
          className="field h-9 w-auto py-0 pl-2 pr-7 text-xs font-medium tabular-nums"
          value={prefs.rateMode === "auto" ? "auto" : String(prefs.manualRate)}
          onChange={(e) => setPrefs(e.target.value === "auto" ? { rateMode: "auto" } : { rateMode: "manual", manualRate: Number(e.target.value) })}
        >
          <option value="auto">Auto {prefs.rateMode === "auto" ? `${rate.toFixed(2)}×` : ""}</option>
          {RATES.map((r) => <option key={r} value={r}>{r}×</option>)}
        </select>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-200 px-3 pb-2.5">
        <Chip icon="captions" on={prefs.subtitles} onClick={() => setPrefs({ subtitles: !prefs.subtitles })} title="Subtitles (c)">CC</Chip>
        <Chip icon="scissors" on={prefs.edit.skipCuts} onClick={() => setPrefs({ edit: { ...prefs.edit, skipCuts: !prefs.edit.skipCuts } })} title="Skip cuts: off-topic, admin, breaks (s)">Cuts</Chip>
        <Chip icon="fastForward" on={prefs.edit.skipPauses} onClick={() => setPrefs({ edit: { ...prefs.edit, skipPauses: !prefs.edit.skipPauses } })} title="Skip pauses (p)">Pauses</Chip>
        <Chip icon="fastForward" on={tightened} onClick={() => tightenHere()} title="Still slow here? Trim pauses harder in this chapter (t; shift+t undoes)">Tighten</Chip>
        {src.examples.length > 0 && (
          <Chip icon="target" on={!!prefs.edit.examplesOnly} onClick={() => setPrefs({ edit: { ...prefs.edit, examplesOnly: !prefs.edit.examplesOnly } })} title="Play only the worked examples">Examples</Chip>
        )}
        <Chip icon="repeat" onClick={sayAgain} title="Say that again: replay this line at 1× (a)">Again</Chip>
        <Chip icon="check" on={watched} onClick={() => resume.mark([key], !watched)} title={watched ? "Watched: tap to mark unwatched" : "Mark as watched"}>Watched</Chip>
        <span className="flex-1" />
        {(src.tiers?.length ?? 0) > 0 && (
          <select aria-label="Quality" className="field h-8 w-auto py-0 pl-2 pr-7 text-xs" value={prefs.quality ?? ""} onChange={(e) => setQuality(e.target.value ? Number(e.target.value) : null)}>
            <option value="">Full quality</option>
            {src.tiers!.map((h) => <option key={h} value={h}>{h}p</option>)}
          </select>
        )}
        <CtrlButton icon="skipPrev" label={prev ? `Previous: ${prev.label} ${prev.title}` : "First recording"} disabled={!prev} onClick={() => prev && go(prev)} small />
        <CtrlButton icon="skipNext" label={next ? `Next: ${next.label} ${next.title}` : "Last recording"} disabled={!next} onClick={() => next && go(next)} small />
        <CtrlButton icon="pip" label="Picture in picture" onClick={pip} small />
        <CtrlButton icon="maximize" label="Fullscreen" onClick={fullscreen} small />
      </div>

      <div className="flex shrink-0 gap-1 border-b border-slate-200 px-2" role="tablist" aria-label="Lecture details">
        {([["chapters", "Chapters"], ["examples", `Examples${src.examples.length ? ` · ${src.examples.length}` : ""}`], ["transcript", "Transcript"], ["edits", "Edits"]] as const).map(([k, label]) => (
          <button
            key={k}
            role="tab"
            aria-selected={prefs.panel === k}
            onClick={() => setPrefs({ panel: k })}
            className="relative px-2.5 py-2 text-xs font-medium text-slate-500 hover:text-slate-900 aria-selected:text-slate-900 aria-selected:after:absolute aria-selected:after:inset-x-2 aria-selected:after:bottom-0 aria-selected:after:h-0.5 aria-selected:after:rounded-full aria-selected:after:bg-brand-600 pointer-coarse:py-3"
          >
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {prefs.panel === "chapters" && <Chapters src={src} tl={tl} t={t} seek={seek} chapterIdx={chapterIdx} />}
        {prefs.panel === "examples" && <Examples src={src} tl={tl} t={t} focus={focus} playExample={playExample} prefs={prefs} setPrefs={setPrefs} />}
        {prefs.panel === "transcript" && <Transcript src={src} t={t} seek={seek} />}
        {prefs.panel === "edits" && (
          <Edits src={src} tl={tl} rate={rate} prefs={prefs} setPrefs={setPrefs} keepCuts={keepCuts} setKeepCuts={setKeepCuts} seek={seek} pauses={pauses} local={local} setLocal={updateLocal} />
        )}
      </div>
    </div>
  );
}

function Banner({ children }: { children: React.ReactNode }) {
  return <div className="absolute inset-x-2 top-2 flex items-center gap-1.5 rounded-lg bg-black/70 px-2.5 py-1.5 text-xs text-on-accent backdrop-blur">{children}</div>;
}

function OverlayButton({ label, on, onClick, children }: { label: string; on?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button aria-label={label} title={label} aria-pressed={on} onClick={onClick} className={`grid size-7 shrink-0 place-items-center rounded-md text-sm hover:bg-on-accent/20 ${on ? "bg-on-accent/25" : ""}`}>
      {children}
    </button>
  );
}

function CtrlButton({ icon, label, onClick, disabled, big, small, filled }: { icon: IconName; label: string; onClick: () => void; disabled?: boolean; big?: boolean; small?: boolean; filled?: boolean }) {
  return (
    <button
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`icon-btn shrink-0 ${big ? "size-11 text-xl text-slate-900" : small ? "size-8 text-base pointer-coarse:size-10" : "size-10 text-lg"}`}
    >
      <Icon name={icon} {...(filled ? { fill: "currentColor" } : {})} />
    </button>
  );
}

function Chip({ icon, on, onClick, title, children }: { icon: IconName; on?: boolean; onClick: () => void; title: string; children: React.ReactNode }) {
  return (
    <button
      title={title}
      aria-pressed={on}
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1 rounded-full border border-slate-200 px-2.5 text-xs font-medium text-slate-600 transition-colors hover:border-slate-300 hover:text-slate-900 aria-pressed:border-brand-200 aria-pressed:bg-brand-50 aria-pressed:text-brand-700 pointer-coarse:h-9"
    >
      <Icon name={icon} className="text-[13px]" />
      {children}
    </button>
  );
}

function Subtitles({ lines, t, karaoke }: { lines: Line[]; t: number; karaoke: boolean }) {
  const line = lines[atTime(lines, t)];
  if (!line || t > line.end) return null;
  const k = currentWord(line, t);
  return (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 text-center leading-snug" style={{ fontSize: "clamp(13px, 3.4cqw, 26px)" }}>
      <span className="rounded-md bg-black/70 box-decoration-clone px-2 py-0.5 text-on-accent">
        {line.words.map((w, j) => (
          <span key={j} className={!karaoke ? "" : j < k ? "text-on-accent" : j === k ? "text-amber-300" : "text-on-accent/65"}>{w[2]} </span>
        ))}
      </span>
    </div>
  );
}

function SeekBar({ src, tl, t, onSeek }: { src: Source; tl: Timeline; t: number; onSeek: (s: number) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; v: number } | null>(null);
  const dragging = useRef(false);
  const total = tl.virtualDuration || 1;
  const pct = (source: number) => `${(tl.toVirtual(source) / total) * 100}%`;
  const at = (e: RPointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    const x = Math.min(r.width, Math.max(0, e.clientX - r.left));
    return { x, v: (x / r.width) * total };
  };
  const hc = hover ? src.chapters[atTime(src.chapters, tl.toSource(hover.v))] : undefined;
  return (
    <div
      ref={bar}
      role="slider"
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(total)}
      aria-valuenow={Math.round(tl.toVirtual(t))}
      className="relative mx-3 mt-2 flex h-6 shrink-0 cursor-pointer touch-none items-center"
      onPointerDown={(e) => {
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        onSeek(tl.toSource(at(e).v));
      }}
      onPointerMove={(e) => {
        const h = at(e);
        if (e.pointerType === "mouse") setHover(h);
        if (dragging.current) onSeek(tl.toSource(h.v));
      }}
      onPointerUp={() => (dragging.current = false)}
      onPointerCancel={() => (dragging.current = false)}
      onLostPointerCapture={() => (dragging.current = false)}
      onPointerLeave={() => setHover(null)}
    >
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
        {src.examples.map((e) => (
          <div key={e.id} className="absolute inset-y-0 bg-amber-300/80" style={{ left: pct(e.start), width: `calc(${pct(e.end)} - ${pct(e.start)})` }} />
        ))}
        <div className="absolute inset-y-0 left-0 bg-brand-600" style={{ width: pct(t) }} />
        {src.chapters.slice(1).map((c) => <div key={c.start} className="absolute inset-y-0 w-0.5 bg-white/80" style={{ left: pct(c.start) }} />)}
      </div>
      <div className="pointer-events-none absolute size-3.5 -translate-x-1/2 rounded-full border-2 border-white bg-brand-600 shadow" style={{ left: pct(t) }} />
      {hover && (
        <div className="pointer-events-none absolute bottom-6 z-10 max-w-48 -translate-x-1/2 truncate rounded-md bg-slate-900 px-2 py-1 text-[11px] text-white" style={{ left: hover.x }}>
          <b className="tabular-nums">{fmt(hover.v)}</b> {hc?.title}
        </div>
      )}
    </div>
  );
}

function Chapters({ src, tl, t, seek, chapterIdx }: { src: Source; tl: Timeline; t: number; seek: (s: number) => void; chapterIdx: number }) {
  const cur = useRef<HTMLLIElement>(null);
  useEffect(() => {
    cur.current?.scrollIntoView({ block: "nearest" });
  }, [chapterIdx]);
  if (!src.indexed || !src.chapters.length) return <Empty>Chapters for this recording haven&rsquo;t been indexed yet.</Empty>;
  return (
    <ol className="py-1">
      {src.chapters.map((c, i) => {
        const on = i === chapterIdx;
        const a = tl.toVirtual(c.start);
        const b = tl.toVirtual(src.chapters[i + 1]?.start ?? src.duration);
        const progress = on && b > a ? Math.min(1, Math.max(0, (tl.toVirtual(t) - a) / (b - a))) : 0;
        return (
          <li key={c.start} ref={on ? cur : undefined}>
            <button onClick={() => seek(c.start)} className={`relative flex w-full items-baseline gap-3 overflow-hidden px-3 py-2 text-left pointer-coarse:py-2.5 ${on ? "bg-brand-50 font-medium text-brand-800" : i < chapterIdx ? "text-slate-500 hover:bg-slate-50" : "text-slate-700 hover:bg-slate-50"}`}>
              <span className="w-11 shrink-0 text-right text-xs tabular-nums text-slate-400">{fmt(a)}</span>
              <span className="min-w-0 flex-1">{c.title}</span>
              {on && <span className="absolute bottom-0 left-0 h-0.5 bg-brand-600" style={{ width: `${progress * 100}%` }} />}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

function Examples({ src, tl, t, focus, playExample, prefs, setPrefs }: { src: Source; tl: Timeline; t: number; focus: Example | null; playExample: (e: Example) => void; prefs: Prefs; setPrefs: (p: Partial<Prefs>) => void }) {
  const rated = useRatings();
  const base = `${src.module}/${src.id}`;
  if (!src.examples.length) return <Empty>{src.indexed ? "No worked examples in this recording." : "Worked examples for this recording haven't been indexed yet."}</Empty>;
  return (
    <div>
      <label className="flex items-center justify-between gap-3 border-b border-slate-100 px-3 py-2 text-xs text-slate-600">
        Pause when an example I open finishes
        <input type="checkbox" className="switch" checked={prefs.stopAtExampleEnd} onChange={(e) => setPrefs({ stopAtExampleEnd: e.target.checked })} />
      </label>
      <ul className="divide-y divide-slate-100">
        {src.examples.map((e) => {
          const on = t >= e.start && t < e.end;
          const k = `${base}/${e.id}`;
          return (
            <li key={e.id} className={`px-3 py-2 ${focus?.id === e.id ? "bg-amber-50" : on ? "bg-brand-50" : ""}`}>
              <button onClick={() => playExample(e)} className="flex w-full items-baseline gap-3 text-left">
                <span className="w-11 shrink-0 text-right text-xs tabular-nums text-slate-400">{fmt(tl.toVirtual(e.start))}</span>
                <span className="min-w-0 flex-1">
                  {e.ref && <span className="mr-1 rounded bg-amber-100 px-1 py-px text-[11px] font-semibold text-amber-800">{e.ref}</span>}
                  <span className="text-slate-800">{exampleTitle(e)}</span>
                  {e.summary && <span className="mt-0.5 block text-xs text-slate-500">{e.summary}</span>}
                </span>
              </button>
              <div className="mt-1.5 flex gap-1 pl-14">
                {(Object.keys(RATING_LABEL) as Rating[]).map((r) => (
                  <button
                    key={r}
                    aria-pressed={rated[k] === r}
                    onClick={() => ratings.set(k, rated[k] === r ? null : r)}
                    className="rounded-full border border-slate-200 px-2 py-0.5 text-[11px] text-slate-500 hover:text-slate-800 aria-pressed:border-transparent aria-pressed:bg-slate-900 aria-pressed:text-[var(--surface)]"
                  >
                    {RATING_LABEL[r]}
                  </button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const Paragraph = memo(function Paragraph({ line, word, seek }: { line: Line; word: number; seek: (s: number) => void }) {
  return (
    <p data-on={word >= 0 || undefined} className={`rounded-lg px-2 py-1.5 leading-relaxed ${word >= 0 ? "bg-brand-50" : ""}`}>
      <button className="mr-1.5 text-xs tabular-nums text-slate-400 hover:text-brand-600" onClick={() => seek(line.start)}>{fmt(line.start)}</button>
      {line.words.map((w, j) => (
        <span key={j} className={`cursor-pointer hover:underline ${j === word ? "font-medium text-brand-700" : "text-slate-700"}`} onClick={() => seek(w[0])}>{w[2]} </span>
      ))}
    </p>
  );
});

function Transcript({ src, t, seek }: { src: Source; t: number; seek: (s: number) => void }) {
  const paras = useMemo(() => buildParagraphs(src.words), [src.words]);
  const [q, setQ] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const i = atTime(paras, t);
  const active = paras[i] && t <= paras[i].end + 2.5 ? i : -1;
  const w = active >= 0 ? currentWord(paras[active], t) : -1;
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const texts = useMemo(() => paras.map((p) => p.words.map((x) => x[2]).join(" ").toLowerCase()), [paras]);
  const shown = terms.length ? paras.filter((_, j) => terms.every((x) => texts[j].includes(x))) : paras;
  useEffect(() => {
    if (!follow || terms.length || active < 0) return;
    box.current?.querySelector("[data-on]")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [active, follow, terms.length]);
  return (
    <div>
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-slate-100 bg-[var(--surface)] px-3 py-2">
        <input type="search" className="field h-9 flex-1 py-0" placeholder="Find in transcript" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="flex items-center gap-1.5 text-xs text-slate-500">
          <input type="checkbox" className="switch" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          Follow
        </label>
      </div>
      <div ref={box} className="space-y-0.5 p-1.5">
        {shown.map((p) => <Paragraph key={p.start} line={p} word={paras[active] === p ? w : -1} seek={seek} />)}
        {terms.length > 0 && shown.length === 0 && <Empty>Not said in this recording.</Empty>}
      </div>
    </div>
  );
}

function Edits({ src, tl, rate, prefs, setPrefs, keepCuts, setKeepCuts, seek, pauses, local, setLocal: updateLocal }: {
  src: Source; tl: Timeline; rate: number; prefs: Prefs; setPrefs: (p: Partial<Prefs>) => void; keepCuts: number[]; setKeepCuts: (k: number[]) => void;
  seek: (s: number) => void; pauses: [number, number][]; local: LocalPause[]; setLocal: (l: LocalPause[]) => void;
}) {
  const active = new Set(activeCuts(src.cuts, { ...prefs.edit, keepCuts }));
  const cats = [...new Set(src.cuts.map((c) => c.category))];
  const pauseSec = pauses.reduce((a, [x, y]) => a + y - x, 0);
  const kept = useMemo(() => keptWpm(src.words, tl), [src.words, tl]);
  const setCat = (c: CutCategory, skip: boolean) => {
    const keep = prefs.edit.keepCategories.filter((x) => x !== c);
    setPrefs({ edit: { ...prefs.edit, keepCategories: skip ? keep : [...keep, c] } });
  };
  return (
    <div className="space-y-1 px-3 py-2">
      <div className="mb-2 grid grid-cols-3 overflow-hidden rounded-xl border border-slate-200 text-center">
        <Fact label="Recording" value={fmt(src.duration)} />
        <Fact label="Kept" value={fmt(tl.virtualDuration)} />
        <Fact label={`At ${rate.toFixed(2)}×`} value={fmt(tl.virtualDuration / rate)} strong />
      </div>
      <p className="pb-1 text-xs text-slate-500">Speech {Math.round(kept)} → {Math.round(kept * rate)} words per minute.</p>
      <EditRow label="Skip pauses" hint={`${pauses.length} pauses, ${fmt(pauseSec)}`} checked={prefs.edit.skipPauses} onChange={(v) => setPrefs({ edit: { ...prefs.edit, skipPauses: v } })} />
      {prefs.edit.skipPauses && (
        <div className="space-y-2 rounded-lg bg-slate-50 p-2.5 text-xs">
          <label className="flex items-center justify-between gap-2">
            Keep at most
            <select className="field h-8 w-auto py-0 text-xs" value={prefs.pauseMax == null ? "reviewed" : String(prefs.pauseMax)} onChange={(e) => setPrefs({ pauseMax: e.target.value === "reviewed" ? null : Number(e.target.value) })}>
              <option value="reviewed">Reviewed pauses (default)</option>
              {PAUSE_LEVELS.map((l) => <option key={l} value={l}>{l} s of each pause</option>)}
            </select>
          </label>
          {local.map((l, i) => (
            <div key={`${l.start}-${l.end}`} className="flex items-center gap-2">
              <button className="min-w-0 flex-1 truncate text-left text-brand-700 hover:underline" onClick={() => seek(l.start)}>{l.label ?? `${fmt(l.start)}–${fmt(l.end)}`}</button>
              <select className="field h-8 w-auto py-0 text-xs" value={l.max} onChange={(e) => updateLocal(local.map((x, j) => (j === i ? { ...x, max: Number(e.target.value) } : x)))}>
                {PAUSE_LEVELS.map((v) => <option key={v} value={v}>{v} s</option>)}
              </select>
              <button className="icon-btn size-8" aria-label="Back to the global setting" onClick={() => updateLocal(local.filter((_, j) => j !== i))}><Icon name="x" /></button>
            </div>
          ))}
        </div>
      )}
      <EditRow label="Skip cuts" hint={`${src.cuts.length} reviewed stretches`} checked={prefs.edit.skipCuts} onChange={(v) => setPrefs({ edit: { ...prefs.edit, skipCuts: v } })} />
      {prefs.edit.skipCuts && cats.length > 0 && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-lg bg-slate-50 p-2.5 text-xs">
          {cats.map((c) => (
            <label key={c} className="flex items-center gap-2">
              <input type="checkbox" checked={!prefs.edit.keepCategories.includes(c)} onChange={(e) => setCat(c, e.target.checked)} />
              {CATEGORY_LABEL[c] ?? c}
            </label>
          ))}
        </div>
      )}
      {src.examples.length > 0 && (
        <EditRow label="Examples only" hint={`Play just the ${src.examples.length} worked examples`} checked={!!prefs.edit.examplesOnly} onChange={(v) => setPrefs({ edit: { ...prefs.edit, examplesOnly: v } })} />
      )}
      {src.cuts.length > 0 && (
        <ul className="mt-2 divide-y divide-slate-100 rounded-xl border border-slate-200">
          {src.cuts.map((c, i) => (
            <li key={i} className={`flex items-center gap-2 px-2.5 py-2 ${active.has(c) ? "" : "opacity-60"}`}>
              <input
                type="checkbox"
                aria-label="Skip this stretch"
                checked={active.has(c)}
                disabled={!prefs.edit.skipCuts || prefs.edit.keepCategories.includes(c.category)}
                onChange={(e) => setKeepCuts(e.target.checked ? keepCuts.filter((k) => k !== i) : [...keepCuts, i])}
              />
              <button className="min-w-0 flex-1 text-left" onClick={() => seek(c.start)}>
                <span className="block text-slate-800">{c.reason}</span>
                <span className="block text-[11px] text-slate-500">{fmt(c.start)} · {fmt(c.end - c.start)} · {CATEGORY_LABEL[c.category] ?? c.category}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EditRow({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center justify-between gap-3 py-2">
      <span>
        <span className="block font-medium text-slate-800">{label}</span>
        <span className="block text-xs text-slate-500">{hint}</span>
      </span>
      <input type="checkbox" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function Fact({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="border-r border-slate-100 px-2 py-2 last:border-0">
      <div className={`text-sm font-semibold tabular-nums ${strong ? "text-brand-700" : "text-slate-800"}`}>{value}</div>
      <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">{label}</div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-8 text-center text-sm text-slate-500">{children}</p>;
}
