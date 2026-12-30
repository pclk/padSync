import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { isGuest } from "@/lib/guest";
import { useSyncStatus } from "@/lib/hooks";
import { paperOf } from "@/lib/paper";
import { EvidenceFlags } from "./EvidenceFlags";
import { RESUME_EVENT, type ResumeDetail } from "@/lib/study-session";
import { notebookTabs, selectedNotebookTab } from "@/lib/layout-mode";
import { usePopover } from "./chat/Popover";
import { StudyPanel, StudyStrip, useSectionStudy } from "./StudyPanel";
import { useLiveQuery } from "dexie-react-hooks";
import { copySectionImage, sectionSource, sectionStats } from "@/lib/export";
import { pageName } from "@/lib/pdf-meta";
import { slideHalves } from "@/lib/slide-layout";
import { placeOf } from "@/lib/reading";
import { downloadFile } from "@/lib/download";
import { renderMarkdown } from "@/lib/markdown";
import { useShowCopyButtons } from "@/lib/settings";
import {
  insertSectionAfter,
  logEvent,
  setDeleted,
  setPaper,
  swapSectionOrder,
} from "@/lib/store";
import type { Selection } from "@/ink/controller";
import type { NotebookEntity, PresenceEntity, ReadingData, SectionEntity } from "@/lib/types";
import { EarlierQuestions } from "./AskPanel";
import { useContainScroll } from "./contain-scroll";
import { ChatPanel } from "./chat/ChatPanel";
import type { ContextTarget } from "./chat/ContextPicker";
import { LecturePanel, usePageLinks } from "./lecture/LecturePanel";
import { NotebookGlyph } from "./NotebookGlyph";
import { Icon, type IconName } from "./Icons";
import { MaterialPanel } from "./MaterialPanel";
import { ReadingBar } from "./ReadingBar";
import type { PackPage } from "@/lib/pack";
import type { PanelMode } from "@/lib/chat-types";
import { PROMPT_EVENT } from "@/lib/prompts";
import { CHAT_PING_EVENT, type ChatPingDetail } from "@/lib/chat-handoff";
import type { UndoStack } from "@/ink/undo";
import type { ConversionReport } from "@/lib/fidelity";

const UpdatePdfDialog = lazy(() => import("./UpdatePdfDialog").then((m) => ({ default: m.UpdatePdfDialog })));
const PaperDialog = lazy(() => import("./PaperPicker").then((m) => ({ default: m.PaperDialog })));
const PageHistory = lazy(() => import("./PageHistory").then((m) => ({ default: m.PageHistory })));
const FidelityPreviewDialog = lazy(() => import("./FidelityPreviewDialog").then((m) => ({ default: m.FidelityPreviewDialog })));

interface Props {
  desktop?: boolean;
  /** Where the panel starts: under the desktop's bar. */
  top?: number;
  shown?: boolean;
  openPanel?(): void;
  otherNotebook?: NotebookEntity | null;
  mode?: PanelMode;
  width?: number;
  notebookId: string;
  notebookTitle: string;
  selection: Selection | null;
  sections: SectionEntity[];
  current: SectionEntity | null;
  sectionEl: (id: string) => HTMLElement | undefined;
  follow: boolean;
  setFollow: (v: boolean) => void;
  ipad: PresenceEntity | null;
  onJump: (id: string) => void;
  /** Annotation packs: each section's page in its PDF's page map (lib/pack.ts). */
  packMap?: Map<string, PackPage>;
  /** What the chat would send, for the notebook to mark (ContextPicker). */
  onTarget?: (t: ContextTarget | null) => void;
  /** A book's reading settings (ContextPicker). */
  reading?: ReadingData | null;
  /** Sections folded away on screen (Questions only): exported all the same, and the preview says so. */
  hiddenSections?: ReadonlySet<string>;
  /** The editor's undo, so a restore from page history can be undone. */
  undo?: UndoStack;
  /** A timed paper is being sat: the chat waits until it's submitted (FT-023). */
  aiLocked?: boolean;
}

function fmt(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Whether the section card, with its statistics, can be seen: the panel shown, on the Section or
 *  Contents tab, and on the Mac with the actions popover open (it lives there). */
export const sectionStatsVisible = (v: { shown?: boolean; tab: string; desktop?: boolean; actionsOpen: boolean }) =>
  v.shown !== false && (v.tab === "section" || v.tab === "contents") && (!v.desktop || v.actionsOpen);

/** A section's statistics, kept live while shown (sectionStats reads erased strokes too). */
export const SectionStatsView = memo(function SectionStatsView({ sectionId, sectionHlc, timeLimitMinutes }: { sectionId: string; sectionHlc: string; timeLimitMinutes?: number }) {
  const stats = useLiveQuery(() => sectionStats(sectionId), [sectionId, sectionHlc]);
  if (!stats) return null;
  return (
    <dl className="grid grid-cols-3 border-t border-slate-100" data-section-stats>
      <Stat label="Strokes" value={String(stats.strokes)} />
      <Stat label="Erased" value={String(stats.erased)} />
      <Stat label="Pen time" value={fmt(stats.inkMs)} />
      <Stat label="First → last" value={fmt(stats.spanMs)} />
      <Stat label="Visits" value={String(stats.focusEvents)} />
      <Stat label="Limit" value={timeLimitMinutes ? `${timeLimitMinutes}m` : "—"} />
    </dl>
  );
});

export function SidePanel(p: Props) {
  const { current } = p;
  const [wantedTab, setTab] = useState("chat");
  const study = useSectionStudy(p.notebookId, current, p.shown !== false && (p.desktop || wantedTab === "study"));
  const links = usePageLinks(current);
  // Once a page with lecture links has shown, the Lecture tab stays for this notebook: a clip keeps
  // playing while you (or the iPad) move on to pages without links.
  const [lectureSeen, setLectureSeen] = useState(false);
  if (links.length && !lectureSeen) setLectureSeen(true);
  const tabs = notebookTabs({ desktop: !!p.desktop, book: !!p.reading, pack: !!p.packMap?.size, lecture: lectureSeen || !!links.length, study: !!study });
  const tab = selectedNotebookTab(wantedTab, tabs);
  const { open: actionsOpen, setOpen: setActionsOpen, ref: actionsRef } = usePopover();
  const [toast, setToast] = useState<string | null>(null);
  const [showSolution, setShowSolution] = useState(false);
  const [play, setPlay] = useState<{ path: string; n: number; sectionId?: string } | null>(null);
  const [showCopy] = useShowCopyButtons();

  // A prompt from the iPad's prompt menu goes to the chat, so show it.
  useEffect(() => {
    const show = () => setTab("chat");
    window.addEventListener(PROMPT_EVENT, show);
    return () => window.removeEventListener(PROMPT_EVENT, show);
  }, []);

  // A resumed session's lecture opens at its time; its chat shows (FT-021, lib/study-session.ts).
  const openPanelForResume = p.openPanel;
  useEffect(() => {
    const resumed = (e: Event) => {
      const d = (e as CustomEvent<ResumeDetail>).detail;
      if (d.lecture) {
        setTab("lecture");
        setPlay((prev) => ({ path: `/watch/${encodeURIComponent(d.lecture!.module)}/${encodeURIComponent(d.lecture!.id)}?t=${d.lecture!.t}`, n: (prev?.n ?? 0) + 1 }));
      } else if (d.chatThreadId) setTab("chat");
      openPanelForResume?.();
    };
    window.addEventListener(RESUME_EVENT, resumed);
    return () => window.removeEventListener(RESUME_EVENT, resumed);
  }, [openPanelForResume]);
  const { desktop, notebookId, openPanel } = p;
  useEffect(() => {
    if (!desktop) return;
    function showPing(event: Event) {
      if ((event as CustomEvent<ChatPingDetail>).detail?.notebookId !== notebookId) return;
      setTab("chat");
      openPanel?.();
    }
    window.addEventListener(CHAT_PING_EVENT, showPing);
    return () => window.removeEventListener(CHAT_PING_EVENT, showPing);
  }, [desktop, notebookId, openPanel]);

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );
  const flash = (msg: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => setToast(null), 1800);
  };

  const copyImage = () => {
    const el = current && p.sectionEl(current.id);
    if (!current || !el) return;
    copySectionImage(current, el).then(
      () => {
        flash("Image copied: paste into Claude or ChatGPT");
        void logEvent(p.notebookId, current.id, "copy_image");
      },
      (e) => flash(`Copy failed: ${(e as Error).message}`),
    );
  };

  const [exporting, setExporting] = useState<string | null>(null);
  // Stops a long export between pages (performance plan 2.4).
  const exportAbort = useRef<AbortController | null>(null);
  const [checked, setChecked] = useState<ConversionReport | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [paperOpen, setPaperOpen] = useState(false);
  const fileName = `${(p.notebookTitle || "notebook").replace(/[\\/:*?"<>|]/g, "_")}.pdf`;
  // Before rendering anything: what the PDF would lose or differ in from the screen (FT-016). Shown
  // when something is flagged, or when asked for; a clean export goes straight on.
  const exportPdf = (preview = false) => {
    if (exporting) return;
    setExporting("Checking…");
    void import("./PrintNotebook")
      .then(({ exportCheck }) => exportCheck(fileName, [p.notebookId], p.hiddenSections))
      .then(
        (report) => {
          if (report.issues.length || preview) { setExporting(null); setChecked(report); }
          else renderPdf(p.sections);
        },
        (e) => { setExporting(null); flash(`Export failed: ${(e as Error).message}`); },
      );
  };
  const renderPdf = (sections: SectionEntity[]) => {
    setChecked(null);
    setExporting("Preparing…");
    // Off screen, every section: what Questions only folds away or the editor hasn't mounted is still exported.
    const ctl = (exportAbort.current = new AbortController());
    void import("./PrintNotebook")
      .then(({ sectionsPdf }) => sectionsPdf(sections, (done, total) => setExporting(`Page ${done} of ${total}…`), ctl.signal))
      .then(
        (pdf) => downloadFile(fileName, pdf, "application/pdf"),
        (e) => flash(ctl.signal.aborted ? "Export cancelled" : `Export failed: ${(e as Error).message}`),
      )
      .finally(() => { exportAbort.current = null; setExporting(null); });
  };

  const copySource = async () => {
    if (!current) return;
    await navigator.clipboard.writeText(await sectionSource(current));
    flash("Question text copied");
    void logEvent(p.notebookId, current.id, "copy_source");
  };

  // Scrolling over the panel never moves the notebook behind it.
  const aside = useRef<HTMLElement>(null);
  useContainScroll(aside);

  const idx = current ? p.sections.findIndex((s) => s.id === current.id) : -1;
  const ipadHere = p.ipad && p.ipad.notebookId === p.notebookId;

  const statsVisible = sectionStatsVisible({ shown: p.shown, tab, desktop: p.desktop, actionsOpen });

  const sectionActions = (
    <>
      <FollowCard follow={p.follow} setFollow={p.setFollow} ipad={p.ipad} ipadHere={!!ipadHere} sections={p.sections} />

      {current && (
        <SectionCard title={current.data.title ?? `Page ${idx + 1}`} eyebrow={`Page ${idx + 1} of ${p.sections.length}`}>
          <div className="flex gap-1.5 px-3 pb-3" role="group" aria-label="Arrange section">
            <ArrangeButton icon="arrowUp" label="Move up" short="Up" disabled={idx <= 0} onClick={() => swapSectionOrder(current, p.sections[idx - 1])} />
            <ArrangeButton icon="arrowDown" label="Move down" short="Down" disabled={idx >= p.sections.length - 1} onClick={() => swapSectionOrder(current, p.sections[idx + 1])} />
            <ArrangeButton icon="plus" label="Blank page after" short="New page" onClick={() => insertSectionAfter(p.notebookId, current, p.sections)} />
            <ArrangeButton icon="file" label="Change paper and page size" short="Paper" onClick={() => setPaperOpen(true)} />
            <ArrangeButton
              icon="trash"
              label="Delete this section"
              short="Delete"
              danger
              disabled={p.sections.length <= 1}
              onClick={() => confirm("Delete this section? (Its ink is kept in history.)") && setDeleted([current.id], true)}
            />
          </div>

          {/* Mounted only while on screen: its query rereads the section's whole stroke history
              on every pen lift, which no one should pay for while it's hidden. */}
          {statsVisible && <SectionStatsView key={current.id} sectionId={current.id} sectionHlc={current.hlc} timeLimitMinutes={current.data.timeLimitMinutes} />}

          {current.data.solution && (
            <div className="border-t border-slate-100 p-3">
              <button
                className="flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left font-medium text-slate-700 hover:text-slate-900"
                aria-expanded={showSolution}
                onClick={() => setShowSolution(!showSolution)}
              >
                <Icon name="bulb" className="text-base text-amber-500" />
                <span className="flex-1">Solution</span>
                <span className="text-xs font-medium text-brand-700">{showSolution ? "Hide" : "Reveal"}</span>
              </button>
              {showSolution && (
                <div
                  className="prose-pad mt-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(current.data.solution) }}
                />
              )}
            </div>
          )}
        </SectionCard>
      )}

      {current && (
        <div className="space-y-2">
          <GroupLabel>Tools</GroupLabel>
          {showCopy && (
            <div className="grid grid-cols-2 gap-2" data-testid="copy-buttons">
              <button className="btn btn-primary" onClick={copyImage}>
                <Icon name="image" />Copy as image
              </button>
              <button className="btn btn-secondary" onClick={copySource}>
                <Icon name="copy" />Copy question text
              </button>
            </div>
          )}
          <div className="flex gap-2">
            <button className="btn btn-secondary flex-1" onClick={() => exportPdf()} disabled={!!exporting}>
              <Icon name="fileDown" />
              {exporting ?? "Export notebook as PDF"}
            </button>
            {exporting && exporting !== "Checking…" ? (
              <button className="btn btn-ghost" onClick={() => exportAbort.current?.abort()} data-cancel-export>
                Cancel
              </button>
            ) : (
              <button className="btn btn-ghost" onClick={() => exportPdf(true)} disabled={!!exporting} title="See the pages and anything that won't come through before downloading">
                Check first
              </button>
            )}
          </div>
          {p.sections.some((s) => s.data.pdf) && (
            <button className="btn btn-secondary w-full" onClick={() => setUpdating(true)} data-update-pdf>
              <Icon name="import" />
              Update the PDF…
            </button>
          )}
          {updating && <Suspense fallback={null}><UpdatePdfDialog notebookId={p.notebookId} onClose={() => setUpdating(false)} /></Suspense>}
          {paperOpen && current && (
            <Suspense fallback={null}>
              <PaperDialog
                initial={paperOf(current.data)}
                pageCount={p.sections.length}
                slides={slideHalves(p.sections, current)}
                onCancel={() => setPaperOpen(false)}
                onApply={(paper, o) => {
                  setPaperOpen(false);
                  void setPaper(p.notebookId, o.all ? p.sections.map((s) => s.id) : [current.id], paper, o).then((n) => flash(n ? `${n === 1 ? "Slide" : `${n} slides`} ${o.half ? "on the left half" : "at full width"}` : o.all ? "Paper changed on every page" : "Paper changed"));
                }}
              />
            </Suspense>
          )}
          <button className="btn btn-secondary w-full" onClick={() => setHistoryOpen(true)} data-open-history>
            <Icon name="clock" />
            Page history
          </button>
          {historyOpen && <Suspense fallback={null}><PageHistory notebookId={p.notebookId} section={current} undo={p.undo} onClose={() => setHistoryOpen(false)} /></Suspense>}
          {checked && (
            <Suspense fallback={null}>
              <FidelityPreviewDialog
                report={checked}
                onCancel={() => setChecked(null)}
                onContinue={() => renderPdf(p.sections)}
                alternative={p.hiddenSections?.size ? { label: "Export shown pages only", onChoose: () => renderPdf(p.sections.filter((s) => !p.hiddenSections!.has(s.id))) } : undefined}
              />
            </Suspense>
          )}
          <EvidenceFlags notebookId={p.notebookId} sectionId={current.id} />
          <div className="rounded-xl border border-slate-200 bg-white px-3 py-2.5">
            <EarlierQuestions key={current.id} sectionId={current.id} notebookId={p.notebookId} sections={p.sections} />
          </div>
        </div>
      )}
    </>
  );

  return (
    <aside
      ref={aside}
      style={{ top: p.top, width: p.width ?? 360, display: p.shown !== false ? undefined : "none" }}
      className="side-panel fixed bottom-0 right-0 top-0 z-30 flex max-w-full max-[872px]:top-[72px] flex-col overflow-hidden border-l border-slate-200 bg-white text-sm transition-[width] duration-150 motion-reduce:transition-none"
    >
      <div
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-100 px-3 py-2"
        role="tablist"
        aria-label="Side panel"
      >
        {tabs.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className="shrink-0 rounded-lg px-3 py-2 text-sm font-medium capitalize text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 aria-selected:bg-brand-50 aria-selected:text-brand-700 pointer-coarse:min-h-11"
            onClick={() => setTab(t)}
          >
            {t === "chat" || t === "contents" ? <NotebookGlyph name={t === "chat" ? "chat" : "pages"} className="mr-1.5 align-text-bottom text-base" /> : null}
            {t}
          </button>
        ))}
      </div>
      {tab === "chat" && <ReadingBar notebookId={p.notebookId} reading={p.reading} sections={p.sections} index={idx} />}
      {p.desktop && tab === "chat" && !p.reading && study && <StudyStrip key={study.sectionId} info={study} />}
      {p.aiLocked && tab === "chat" && <p role="status" className="p-4 text-sm text-slate-600" data-ai-locked>AI help is off while the timed paper runs. Submit it to ask about it.</p>}
      <div className={tab === "chat" && !p.aiLocked ? "flex min-h-0 flex-1" : "hidden"}>
        <ChatPanel {...p} mode={p.mode ?? "drawing"} visible={p.shown !== false && tab === "chat"} />
      </div>
      <MaterialPanel
        notebookId={p.notebookId}
        current={current}
        sections={p.sections}
        packMap={p.packMap ?? EMPTY}
        visible={tab === "material"}
        onJump={p.onJump}
        onPlay={(path) => {
          setPlay({ path, sectionId: current?.id, n: (play?.n ?? 0) + 1 });
          setTab("lecture");
        }}
      />
      {/* Always mounted, so a playing clip survives hiding the panel, switching tabs and moving pages. */}
      <LecturePanel links={links} visible={p.shown !== false && tab === "lecture"} request={play} />
      <StudyPanel info={study} visible={tab === "study"} />
      <div className={tab === "section" || tab === "contents" ? "min-h-0 flex-1 overflow-y-auto bg-slate-50/60" : "hidden"}>
        <div className="space-y-4 p-3 pointer-coarse:p-4">
          {!p.desktop && sectionActions}
          <nav aria-label="Outline" className="space-y-2">
            <div className="flex items-center gap-2 pr-1">
              <GroupLabel>Outline</GroupLabel>
              <span className="ml-auto text-xs tabular-nums text-slate-400">{p.sections.length} {p.sections.length === 1 ? "page" : "pages"}</span>
              {p.desktop && (
                <div ref={actionsRef} className="relative">
                  <button data-popover-trigger className="icon-btn size-8" aria-label="Section actions" aria-expanded={actionsOpen} onClick={() => setActionsOpen(!actionsOpen)}>
                    <Icon name="more" />
                  </button>
                  {actionsOpen && (
                    <div className="absolute right-0 top-full z-10 max-h-[65vh] w-80 max-w-[calc(100vw-3rem)] space-y-3 overflow-auto rounded-xl border border-slate-200 bg-white p-3 shadow-lift">
                      {sectionActions}
                    </div>
                  )}
                </div>
              )}
            </div>
            <ol className="overflow-hidden rounded-xl border border-slate-200 bg-white py-1">
              {p.sections.map((s, i) => {
                const here = s.id === current?.id;
                const title = p.desktop ? pageTitle(s, i, p.packMap) : pageName(s.data, i);
                return (
                  <li key={s.id}>
                    <button
                      onClick={() => p.onJump(s.id)}
                      aria-current={here ? "location" : undefined}
                      className={`relative flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors pointer-coarse:py-2.5 ${here ? "bg-brand-50 font-medium text-brand-800" : "text-slate-700 hover:bg-slate-50"}`}
                    >
                      {here && <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-brand-600" />}
                      <span className={`grid size-6 shrink-0 place-items-center rounded-full text-xs tabular-nums ${here ? "bg-brand-600 text-on-accent" : "bg-slate-100 text-slate-500"}`}>{i + 1}</span>
                      <span className={`min-w-0 flex-1 truncate ${title ? "" : "text-slate-400"}`}>{title ?? (s.data.blocks.length ? "Untitled" : "Blank page")}</span>
                      {p.ipad?.data.sectionId === s.id && (
                        <span className="flex shrink-0 items-center gap-1 rounded-full bg-brand-100 px-1.5 py-0.5 text-xs font-medium text-brand-700">
                          <Icon name="tablet" />iPad
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>
        </div>

        {toast && (
          <div className="fixed bottom-4 right-4 z-50 rounded-xl bg-slate-900 px-4 py-2.5 text-white shadow-lift">
            {toast}
          </div>
        )}
      </div>
    </aside>
  );
}

const EMPTY = new Map<string, PackPage>();

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col-reverse items-center border-slate-100 px-2 py-2.5 text-center [&:nth-child(-n+3)]:border-b [&:not(:nth-child(3n))]:border-r">
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">{label}</dt>
      <dd className="text-base font-semibold tabular-nums text-slate-800">{value}</dd>
    </div>
  );
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return <p className="px-1 text-xs font-semibold uppercase tracking-wider text-slate-400">{children}</p>;
}

/** The section in view: where it sits, its title, and what can be done to it. */
function SectionCard({ eyebrow, title, children }: { eyebrow: string; title: string; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-card">
      <header className="px-4 pb-3 pt-3.5">
        <p className="text-xs font-medium uppercase tracking-wider text-slate-400">{eyebrow}</p>
        <h2 className="mt-0.5 text-base font-semibold leading-snug text-slate-900">{title}</h2>
      </header>
      {children}
    </section>
  );
}

function ArrangeButton({ icon, label, short, onClick, disabled, danger }: { icon: IconName; label: string; short: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium transition-colors disabled:opacity-35 pointer-coarse:h-11 ${danger ? "border-rose-200 text-rose-600 enabled:hover:bg-rose-50" : "border-slate-200 text-slate-600 enabled:hover:bg-slate-50 enabled:hover:text-slate-900"}`}
    >
      <Icon name={icon} className="text-sm" />
      {short}
    </button>
  );
}

export function pageTitle(section: SectionEntity, index: number, packMap?: Map<string, PackPage>) {
  if (section.data.chapter) return placeOf(section.data, index);
  return packMap?.get(section.id)?.title || pageName(section.data, index) || (section.data.pdf ? placeOf(section.data, index) : null);
}

// The web editor only receives previews through the server, even inside the Mac app.
function NotebookConnection() {
  const { status, realtimeStatus } = useSyncStatus();
  if (isGuest()) return null;
  const label = realtimeStatus === "live" ? "Server"
    : status === "needs-login" ? "Signed out" : status === "local-only" ? "Device only"
    : status === "offline" ? "Offline" : "Connecting";
  return (
    <Link
      to={realtimeStatus === "live" ? "/settings#performance" : "/settings#account"}
      aria-label={`Notebook connection: ${label}. Open sync settings`}
      title="The web editor uses the server. Open the native Mac and iPad apps for a local connection."
      className="shrink-0 rounded-full border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-600 hover:text-brand-700"
    >
      {label}
    </Link>
  );
}

export function FollowHeader({ follow, setFollow, ipad, notebookId, otherNotebook, sections, packMap }:
  Pick<Props, "follow" | "setFollow" | "ipad" | "notebookId" | "otherNotebook" | "sections" | "packMap">) {
  const { ref, open, setOpen } = usePopover();
  const section = sections.findIndex((s) => s.id === ipad?.data.sectionId);
  const elsewhere = ipad && ipad.notebookId !== notebookId;
  const location = section >= 0 ? pageTitle(sections[section], section, packMap) || `Page ${section + 1}` : "This notebook";
  const status = elsewhere ? `iPad is on ${otherNotebook?.data.title || "another notebook"}`
    : !follow ? "Paused" : ipad ? `Following iPad · ${location}` : "Waiting for iPad";
  const action = follow ? "Pause following" : "Resume following";
  const caption = !follow ? action : !ipad ? "Waiting for iPad" : elsewhere ? "Following iPad" : "Following";
  return (
    <div ref={ref} className="relative shrink-0 text-xs">
      <button data-popover-trigger className="icon-btn text-lg md:hidden" aria-label="iPad and connection" title={status}
        aria-expanded={open} onClick={() => setOpen(!open)}>
        <NotebookGlyph name="follow" className={follow ? "text-brand-700" : "text-slate-500"} />
      </button>
      <div className={`items-center gap-2 max-md:absolute max-md:top-full max-md:right-0 max-md:mt-2 max-md:w-56 max-md:flex-wrap max-md:rounded-xl max-md:border max-md:border-slate-200 max-md:bg-white max-md:p-3 max-md:shadow-lift ${open ? "flex" : "hidden md:flex"}`}>
        <span className="w-full break-words md:hidden">{status}</span>
        <NotebookConnection />
        {elsewhere && otherNotebook && <Link className="truncate font-semibold text-brand-700" title={status} to={`/notebook?id=${encodeURIComponent(otherNotebook.id)}`}>Open iPad notebook</Link>}
        <button className="btn btn-ghost shrink-0 gap-1.5 px-2 aria-pressed:bg-brand-50 aria-pressed:text-brand-700"
          aria-label={follow ? `${caption} · ${action}` : action} title={`${status} · ${action}`}
          aria-pressed={follow} onClick={() => { setFollow(!follow); setOpen(false); }}>
          <NotebookGlyph name="follow" className="text-lg" />
          <span className="md:hidden">{action}</span>
          <span className="max-lg:hidden">{caption}</span>
        </button>
      </div>
    </div>
  );
}

/** Whether the panel follows the section open on the iPad, and where the iPad is. */
function FollowCard({ follow, setFollow, ipad, ipadHere, sections }: { follow: boolean; setFollow: (v: boolean) => void; ipad: PresenceEntity | null; ipadHere: boolean; sections: SectionEntity[] }) {
  const where = !ipad
    ? "No iPad seen yet"
    : ipadHere
      ? `On ${sections.find((s) => s.id === ipad.data.sectionId)?.data.title ?? "this notebook"}`
      : "On another notebook";
  return (
    <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5 shadow-card">
      <span className="relative grid size-9 shrink-0 place-items-center rounded-lg bg-slate-100 text-lg text-slate-600">
        <Icon name="tablet" />
        {ipadHere && <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-white bg-emerald-500" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-slate-800">Follow iPad</span>
        <span className="block truncate text-xs text-slate-500">
          {where}
          {ipadHere && ipad && (
            <>
              {" "}
              · <PresenceAge at={ipad.data.at} />
            </>
          )}
        </span>
      </span>
      <input type="checkbox" className="switch" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
    </label>
  );
}

function PresenceAge({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  return <>{fmt(Math.max(0, now - at))} ago</>;
}
