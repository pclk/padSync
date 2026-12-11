import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { htmlLecternLinks, lecternApi, parseWatch, pdfLecternLinks, useLecternHost, type LecternHost, type LecternLink, type WatchTarget } from "@/lib/lectern";
import { fmt } from "@/lib/lectern/edl";
import { startProgressSync, useResume } from "@/lib/lectern/progress";
import type { Library, SearchHit, SourceSummary } from "@/lib/lectern/types";
import type { SectionEntity } from "@/lib/types";
import { Icon } from "../Icons";
import type { PlayRequest } from "./LecturePlayer";
const LecturePlayer = lazy(() => import("./LecturePlayer").then((m) => ({ default: m.LecturePlayer })));

/**
 * The Lecture tab: the lecture library on the Mac, played through the padSync bridge (bridge/lectern.ts) from any
 * device. Home lists the lecture links printed on the page you're on, what you were watching and every module;
 * tapping one plays it here. The player stays mounted while the tab is hidden, so switching tabs doesn't stop it.
 */
export function LecturePanel({ links, visible, request }: {
  links: LecternLink[];
  visible: boolean;
  /** A link to play, from elsewhere in the panel (the Material tab); `n` changes for each new request. */
  request?: { path: string; n: number } | null;
}) {
  // don't reach for the Mac until the tab is first opened
  const [opened, setOpened] = useState(visible);
  if (visible && !opened) setOpened(true);
  const [hostState, retry] = useLecternHost(opened);
  const host = hostState.status === "ready" ? hostState.host : null;
  const [library, setLibrary] = useState<Library | null>(null);
  const [playing, setPlaying] = useState<PlayRequest | null>(null);
  const [showPlayer, setShowPlayer] = useState(false);
  const n = useRef(0);

  useEffect(() => {
    if (!host) return;
    startProgressSync();
    let live = true;
    lecternApi.library().then((l) => live && setLibrary(l), () => {});
    return () => {
      live = false;
    };
  }, [host]);

  const play = (t: WatchTarget) => {
    setPlaying({ ...t, n: ++n.current });
    setShowPlayer(true);
  };

  const lastRequest = useRef(0);
  useEffect(() => {
    if (!request || request.n === lastRequest.current) return;
    lastRequest.current = request.n;
    const t = parseWatch(request.path);
    if (t) play(t);
  }, [request]);

  const order = library?.modules.find((m) => m.code === playing?.module)?.sources ?? [];

  return (
    <div className={visible ? "flex min-h-0 flex-1 flex-col bg-[var(--surface)]" : "hidden"}>
      {playing && host && (
        <div className={showPlayer ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <div className="flex shrink-0 items-center gap-1 px-1.5 pt-1.5">
            <button className="btn btn-ghost btn-sm" onClick={() => setShowPlayer(false)}>
              <Icon name="back" />Lectures
            </button>
          </div>
          <PageLinks links={links} onPlay={(l) => { const t = parseWatch(l.path); if (t) play(t); }} compact />
          <Suspense fallback={<p className="p-3 text-sm text-slate-500">Loading player…</p>}>
            <LecturePlayer host={host} target={playing} order={order} onOpen={play} />
          </Suspense>
        </div>
      )}
      {!(playing && host && showPlayer) && (
        <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/60">
          {hostState.status === "ready" ? (
            <Home
              host={hostState.host}
              library={library}
              links={links}
              playing={playing}
              onPlay={play}
              onResume={() => setShowPlayer(true)}
            />
          ) : (
            <Status state={hostState} retry={retry} />
          )}
        </div>
      )}
    </div>
  );
}

/** The lecture links on the current page: printed on an annotation pack, or in a generated page's lecture quotes. */
export function usePageLinks(current: SectionEntity | null) {
  const pdf = current?.data.pdf;
  const body = current?.data.html?.body;
  const inHtml = useMemo(() => (body ? htmlLecternLinks(body) : []), [body]);
  const key = pdf ? `${pdf.documentId}:${pdf.page}` : "";
  const [found, setFound] = useState<{ key: string; links: LecternLink[] } | null>(null);
  useEffect(() => {
    if (!pdf) return;
    let live = true;
    pdfLecternLinks(pdf).then((l) => live && setFound({ key: `${pdf.documentId}:${pdf.page}`, links: l }), () => {});
    return () => {
      live = false;
    };
  }, [pdf]);
  if (!pdf) return inHtml;
  return found?.key === key ? found.links : [];
}

function Status({ state, retry }: { state: ReturnType<typeof useLecternHost>[0]; retry: () => void }) {
  if (state.status === "loading") return <p className="p-8 text-center text-slate-500">Looking for your lectures…</p>;
  return (
    <div className="m-3 rounded-xl border border-slate-200 bg-[var(--surface)] p-5 text-center shadow-card">
      <span className="mx-auto grid size-11 place-items-center rounded-full bg-slate-100 text-xl text-slate-500">
        <Icon name="video" />
      </span>
      <h2 className="mt-3 font-semibold text-slate-900">{state.status === "error" ? "Couldn't reach padSync" : "Lectures are offline"}</h2>
      <p className="mx-auto mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
        {state.status === "error"
          ? state.error
          : <>The padSync bridge on your Mac serves your lecture library (~/Lectern/library). Start it, with <code>cloudflared</code> installed, and this tab finds it by itself.</>}
      </p>
      <button className="btn btn-secondary btn-sm mt-4" onClick={retry}><Icon name="refresh" />Try again</button>
    </div>
  );
}

function PageLinks({ links, onPlay, compact }: { links: LecternLink[]; onPlay: (l: LecternLink) => void; compact?: boolean }) {
  if (!links.length) return null;
  if (compact)
    return (
      <div className="flex shrink-0 gap-1.5 overflow-x-auto px-3 pb-1.5 [scrollbar-width:none]">
        {links.map((l) => (
          <button key={l.path} onClick={() => onPlay(l)} title={l.label} className="inline-flex max-w-56 shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-xs text-amber-900 ring-1 ring-amber-200 hover:bg-amber-100 pointer-coarse:py-1.5">
            <Icon name="play" fill="currentColor" className="shrink-0 text-[10px]" />
            <span className="truncate">{l.label.replace(/^▶\s*/, "")}</span>
          </button>
        ))}
      </div>
    );
  return (
    <Group label="Worked on this page">
      <ul className="overflow-hidden rounded-xl border border-amber-200 bg-amber-50/70">
        {links.map((l) => (
          <li key={l.path} className="border-b border-amber-200/70 last:border-0">
            <button onClick={() => onPlay(l)} className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-amber-100/70">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-amber-400 text-[11px] text-white"><Icon name="play" fill="currentColor" className="ml-px" /></span>
              <span className="min-w-0 flex-1 text-xs leading-snug text-amber-950">{l.label.replace(/^▶\s*/, "")}</span>
            </button>
          </li>
        ))}
      </ul>
    </Group>
  );
}

function Home({ host, library, links, playing, onPlay, onResume }: {
  host: LecternHost; library: Library | null; links: LecternLink[]; playing: PlayRequest | null;
  onPlay: (t: WatchTarget) => void; onResume: () => void;
}) {
  const resume = useResume();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<{ q: string; hits: (SearchHit & { sourceLabel?: string })[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) return;
    let live = true;
    const timer = setTimeout(() => lecternApi.search(query).then((h) => live && setHits({ q: query, hits: h }), () => {}), 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q]);

  const byKey = useMemo(() => {
    const m = new Map<string, SourceSummary>();
    for (const mod of library?.modules ?? []) for (const s of mod.sources) m.set(`${mod.code}/${s.id}`, s);
    return m;
  }, [library]);
  const recent = Object.entries(resume)
    .filter(([k, e]) => !e.done && e.t > 30 && byKey.has(k))
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 3);
  const playingSource = playing ? byKey.get(`${playing.module}/${playing.id}`) : undefined;
  const searching = q.trim().length >= 2;

  return (
    <div className="space-y-5 p-3 pointer-coarse:p-4">
      <div className="relative">
        <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input type="search" className="field h-10 pl-9" placeholder="Search every lecture" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search every lecture" />
      </div>

      {searching ? (
        <Group label={hits?.q === q.trim() ? `${hits.hits.length} moment${hits.hits.length === 1 ? "" : "s"}` : "Searching…"}>
          {hits?.q === q.trim() && (
            <ul className="overflow-hidden rounded-xl border border-slate-200 bg-[var(--surface)]">
              {hits.hits.map((h, i) => (
                <li key={i} className="border-b border-slate-100 last:border-0">
                  <button onClick={() => onPlay({ module: h.module, id: h.source, t: h.start })} className="w-full px-3 py-2.5 text-left hover:bg-slate-50">
                    <span className="block text-[11px] font-medium text-slate-400">{h.module} · {h.sourceLabel ?? h.sourceTitle} · {fmt(h.start)}</span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-slate-700">…{h.text}…</span>
                  </button>
                </li>
              ))}
              {hits.hits.length === 0 && <li className="px-3 py-6 text-center text-xs text-slate-500">Not said in any lecture.</li>}
            </ul>
          )}
        </Group>
      ) : (
        <>
          {playing && playingSource && (
            <button onClick={onResume} className="flex w-full items-center gap-3 rounded-xl bg-brand-600 px-3 py-2.5 text-left text-on-accent shadow-card">
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/20"><Icon name="play" fill="currentColor" className="ml-0.5" /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-[11px] font-medium uppercase tracking-wider opacity-80">Now playing</span>
                <span className="block truncate font-medium">{playingSource.label} · {playingSource.title}</span>
              </span>
            </button>
          )}

          <PageLinks links={links} onPlay={(l) => { const t = parseWatch(l.path); if (t) onPlay(t); }} />

          {recent.length > 0 && (
            <Group label="Continue watching">
              <ul className="space-y-2">
                {recent.map(([k, e]) => {
                  const s = byKey.get(k)!;
                  const [module, id] = k.split("/");
                  return (
                    <li key={k}>
                      <button onClick={() => onPlay({ module, id })} className="flex w-full items-center gap-3 rounded-xl border border-slate-200 bg-[var(--surface)] p-2.5 text-left shadow-card hover:border-slate-300">
                        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-600"><Icon name="play" fill="currentColor" className="ml-0.5" /></span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[11px] font-medium text-slate-400">{module} · {s.label}</span>
                          <span className="block truncate font-medium text-slate-800">{s.title}</span>
                          <Progress value={s.duration ? e.t / s.duration : 0} />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Group>
          )}

          <Group label="Modules">
            {!library ? (
              <p className="py-4 text-center text-xs text-slate-500">Loading the library…</p>
            ) : library.modules.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500">No lectures in the library yet. The lecture-exam-prep skill writes them to ~/Lectern/library.</p>
            ) : (
              <ul className="space-y-2">
                {library.modules.map((m) => {
                  const done = m.sources.filter((s) => resume[`${m.code}/${s.id}`]?.done).length;
                  const isOpen = open === m.code;
                  return (
                    <li key={m.code} className="overflow-hidden rounded-xl border border-slate-200 bg-[var(--surface)] shadow-card">
                      <button aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : m.code)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
                        <span className="grid h-10 min-w-10 shrink-0 place-items-center rounded-lg bg-slate-900 px-1.5 text-[10px] font-bold tracking-tight text-[var(--surface)]">{m.code}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-slate-800">{m.title}</span>
                          <span className="block text-xs text-slate-500">{m.sources.length} recordings · {done} watched</span>
                          <Progress value={m.sources.length ? done / m.sources.length : 0} />
                        </span>
                        <Icon name="chevronRight" className={`shrink-0 text-slate-400 transition-transform ${isOpen ? "rotate-90" : ""}`} />
                      </button>
                      {isOpen && (
                        <ol className="border-t border-slate-100">
                          {m.sources.map((s) => {
                            const e = resume[`${m.code}/${s.id}`];
                            return (
                              <li key={s.id} className="border-b border-slate-100 last:border-0">
                                <button onClick={() => onPlay({ module: m.code, id: s.id })} className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-slate-50 pointer-coarse:py-2.5">
                                  <span className={`grid size-6 shrink-0 place-items-center rounded-full text-[11px] ${e?.done ? "bg-emerald-500 text-white" : "bg-slate-100 text-slate-500"}`}>
                                    {e?.done ? <Icon name="check" /> : <Icon name="play" fill="currentColor" className="ml-px text-[9px]" />}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-slate-800">{!s.title.startsWith(s.label) && <span className="text-slate-400">{s.label} </span>}{s.title}</span>
                                    {!e?.done && e && e.t > 30 && <Progress value={s.duration ? e.t / s.duration : 0} />}
                                  </span>
                                  <span className="shrink-0 text-[11px] tabular-nums text-slate-400">{Math.round(s.condensedMinutes)} min</span>
                                </button>
                              </li>
                            );
                          })}
                        </ol>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Group>
          <p className="px-1 text-[11px] text-slate-400">Streaming from {host.device ?? "your Mac"} through the padSync bridge.</p>
        </>
      )}
    </div>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <p className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{label}</p>
      {children}
    </section>
  );
}

function Progress({ value }: { value: number }) {
  return (
    <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-slate-100">
      <span className="block h-full rounded-full bg-brand-500" style={{ width: `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%` }} />
    </span>
  );
}
