import "@/lib/rich-styles";
import { studyTitle } from "@/lib/weekly-pages";
import { useLiveQuery } from "dexie-react-hooks";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { watchLiveInk } from "@/lib/live-ink";
import { LiveViewSender, watchLiveView } from "@/lib/live-view";
import { syncConfigNow } from "@/lib/sync";
import { InkController, type Selection, type ToolState } from "@/ink/controller";
import { getLayerView, normalizeView, notebookLayers, setLayerView } from "@/lib/layers";
import { LayerContext } from "./LayerContext";
import { LayerControl } from "./LayerControl";
import { strokeBox, unionBox, type Box } from "@/ink/geometry";
import type { ContextTarget } from "./chat/ContextPicker";
import { legacyOverrides } from "@/ink/pen-feel";
import { emitActivity, onActivity } from "@/lib/activity";
import { db, deviceId, deviceKind } from "@/lib/db";
import { shouldFollowNotebook } from "@/lib/layout-mode";
import { followIdleMs } from "@/lib/follow-settings";
import { FollowSmoother } from "@/lib/follow-smooth";
import { clockKnown, onRoomFrame, serverNow } from "@/lib/sync-socket";
import { dismissAllPageCallouts, figureUrl, parsePageCallout, showPageCallout } from "@/lib/page-callout";
import { useLayoutMode, useStoredState } from "@/lib/hooks";
import { addTextBox, insertSectionAfter, liveSections, logEvent, putEntities, updateData } from "@/lib/store";
import { advanceReached, READ_DWELL_MS, READING_PROMPTS } from "@/lib/reading";
import { packPages, questionColumn, runOf, type ColumnItem, type PackPage } from "@/lib/pack";
import { readPosition, writePosition } from "@/lib/position";
import { registerDebugProbe } from "@/lib/sync-debug";
import { renderFlag } from "@/lib/render-flags";
import { initialNear, mountedSections, WINDOW_MARGIN_PX } from "@/lib/section-window";
import { RAIL_INSET, columnLayout, fitZoom, gutterFor, overlayInsets, pinchPlacement, quietControls, sidebarWidth, toolbarVariant, verticalPadding, type PinchPlacement, type PinchStart } from "@/lib/notebook-viewport";
import { PAGE_WIDTH, type NotebookData, type NotebookEntity, type PresenceData, type PresenceEntity, type SectionEntity } from "@/lib/types";
import { SectionView } from "./SectionView";
import { SectionSlot } from "./SectionSlot";
import { PlacementTray } from "./PlacementTray";
import { EDIT_TEXTBOX_EVENT } from "./EvidenceFlags";
import { NotebookNavigation, type PageNavigation } from "./NotebookNavigation";
import { SidePanel, FollowHeader, pageTitle } from "./SidePanel";
import { Toolbar } from "./Toolbar";
import { GestureRecognizer, actionLabel, type GestureAction, type GestureAt, type GestureKind, type TouchPoint } from "@/lib/touch-gestures";
import { createLassoLens } from "./lasso-lens";
import { useGestureBindings, useGestureTuning, useLassoSettings, usePrompts } from "@/lib/settings";
import { queuePrompt, type ChatPrompt } from "@/lib/prompts";
import { RadialFan, fanAt, pointAt, promptItems, type FanState } from "./RadialFan";
import { PromptRecorder } from "./PromptRecorder";
import { LassoCircle } from "./LassoCircle";
import { DEFAULT_RAIL, normalizeRail, railFloats, railThickness, type RailLayout } from "@/lib/rail-layout";
import { Icon } from "./Icons";
import { viewFromRects } from "@/lib/section-span";
import { besidePage, encodeImage } from "@/lib/page-images";
import { dialogueOn, freshestDialogueStatus, latestDialogueStatus, pressDialogue } from "@/lib/dialogue";
import { DialogueSubtitles, useDialogueFrame } from "./DialogueSubtitles";
import { htmlPx } from "./SectionContent";
import { cropPng } from "@/lib/ask-bundle";
import { selectedInk, shrinkCrop, startMistakeCard } from "@/lib/mistake-cards";
import { MistakeCardDraft } from "./cards/MistakeCardDraft";
import type { LassoAction } from "@/lib/lasso-settings";

/** Put on the system clipboard by Copy and ⌘C, so ⌘V knows the ink copied here is the newest thing. */
const INK_MARK = "padsync:ink";
import { toLocal } from "@/ink/samples";
import { flushStudySession, localChatThread, publishStudySession, RESUME_EVENT, restoreNotice, takeRestore, type ResumeDetail } from "@/lib/study-session";
import { resume as lecternResume } from "@/lib/lectern/progress";
import { showNotice } from "@/lib/course-notices";
import { ExamBar, FeedbackContext } from "./ExamBar";
import { canRevealFeedback, isActiveTimedExam } from "@/lib/exam-clock";

const emitLocalText = (notebookId: string) => emitActivity({ notebookId, source: "local", kinds: ["text"], at: Date.now() });

// How far two fingers must spread or close (as a share of their distance) before they zoom.
const PINCH_DEAD_ZONE = 0.03;



const TOOL_KINDS: ToolState["kind"][] = ["pen", "highlighter", "eraser", "lasso", "text"];
const DEFAULT_TOOL: ToolState = {
  kind: "pen",
  penColor: "#111827",
  penSize: 3.4,
  hlColor: "#facc15",
  hlSize: 22,
  eraserSize: 24,
};

export default function NotebookEditor() {
  const id = useSearchParams()[0].get("id") ?? "";
  const go = useNavigate();
  const [move, setMove] = useState<{ from: string; title: string; to: string } | null>(null);
  const navigate = useCallback((from: string, title: string, to: string) => {
    setMove({ from, title, to });
    void go(`/notebook?id=${encodeURIComponent(to)}`, { replace: true });
  }, [go]);
  useEffect(() => {
    if (!move || move.to !== id) return;
    const timer = setTimeout(() => setMove(null), 8000);
    return () => clearTimeout(timer);
  }, [id, move]);
  if (!id) return <Missing />;
  return <Editor key={id} notebookId={id} navigate={navigate}
    undoMove={move?.to === id ? { title: move.title, undo: () => {
      setMove(null);
      void go(`/notebook?id=${encodeURIComponent(move.from)}`, { replace: true });
    } } : null} />;
}

function Missing() {
  return (
    <div className="p-10 text-slate-600">
      Notebook not found. <Link to="/" className="text-blue-700 underline">Back to library</Link>
    </div>
  );
}

function Editor({ notebookId, navigate, undoMove }: {
  notebookId: string;
  navigate(from: string, title: string, to: string): void;
  undoMove: { title: string; undo(): void } | null;
}) {
  const kind = deviceKind();
  const isIpad = kind === "ipad";
  const notebook = useLiveQuery(() => db.entities.get(notebookId), [notebookId]) as NotebookEntity | undefined;
  // Handwriting layers (FT-037): the notebook's (synced) and this device's view of them.
  const layerDefs = notebook?.data.layers;
  const inkLayers = useMemo(() => notebookLayers({ layers: layerDefs }), [layerDefs]);
  const storedLayerView = useLiveQuery(() => getLayerView(notebookId), [notebookId]);
  const layerView = useMemo(() => normalizeView(storedLayerView, inkLayers), [storedLayerView, inkLayers]);
  const layerState = useMemo(() => ({ view: layerView, layered: inkLayers.length > 1 }), [layerView, inkLayers]);
  // Any section write re-runs the query with fresh objects; keeping the old object for sections
  // whose hlc did not change lets every other SectionView skip re-rendering.
  const [sectionCache] = useState(() => new Map<string, SectionEntity>());
  const sections = useLiveQuery(
    () =>
      liveSections(notebookId).then((rows) =>
        rows.map((s) => {
          const prev = sectionCache.get(s.id);
          if (prev && prev.hlc === s.hlc) return prev;
          sectionCache.set(s.id, s);
          return s;
        }),
      ),
    [notebookId, sectionCache],
  );

  const [storedTool, setToolState] = useStoredState<ToolState>("padsync.tool", DEFAULT_TOOL);
  // Tool state saved by an older version lacks newer fields; its quick pen feel becomes pen overrides.
  const tool = useMemo(() => {
    const { penSmoothing, penSensitivity, ...rest } = storedTool;
    // A tool only the iPad app has (its painter), restored from its settings, falls back to the pen.
    const kind = TOOL_KINDS.includes(rest.kind) ? rest.kind : "pen";
    return { ...DEFAULT_TOOL, ...rest, kind, pen: rest.pen ?? legacyOverrides(penSmoothing, penSensitivity) };
  }, [storedTool]);
  const [panelOpen, setPanelOpen] = useStoredState("padsync.panel", !isIpad);
  const [follow, setFollow] = useStoredState("padsync.follow", !isIpad);
  // The Mac's tool sidebar; the iPad keeps its floating rail.
  const variant = toolbarVariant(kind);
  // With a mouse the tools stay out of sight, so a docked sidebar lasts only this visit.
  const [quiet] = useState(() => !isIpad && quietControls());
  const [storedSidebar, setStoredSidebar] = useStoredState("padsync.toolSidebar", isIpad);
  const [quietSidebar, setQuietSidebar] = useState(false);
  const [sidebarOpen, setSidebarOpen] = quiet ? [quietSidebar, setQuietSidebar] : [storedSidebar, setStoredSidebar];
  const [storedRail, setRail] = useStoredState<RailLayout>("padsync.rail", DEFAULT_RAIL);
  const [lasso, setLasso] = useLassoSettings(isIpad);
  const rail = useMemo(() => normalizeRail(storedRail), [storedRail]);
  const gutter = gutterFor(kind);
  const viewport = useViewport();
  // A first guess until the layout mode knows the panel width; the refit below corrects it.
  const [zoom, setZoom] = useState(() => (isIpad ? 1 : fitZoom(viewport.w, overlayInsets({ kind, sidebarOpen, quiet, panelWidth: panelOpen ? viewport.w / 2 : 0 }), gutter, PAGE_WIDTH)));
  const [selection, setSelection] = useState<Selection | null>(null);
  /** What the chat would send now (ContextPicker), marked on those pages. */
  const [contextTarget, setContextTarget] = useState<ContextTarget | null>(null);
  /** The picture whose crop frame is open (SectionView), and the frame it opened at. */
  const [cropping, setCropping] = useState<{ sectionId: string; imageId: string; initial: Box } | null>(null);
  /** A card being drafted from a lassoed mistake (FT-018): its editor opens when the draft arrives. */
  const [mistakeDraft, setMistakeDraft] = useState<{ id: string; mine: boolean } | null>(null);
  const [dragging, setDragging] = useState<Set<string> | null>(null);
  const [editingText, setEditingText] = useState<string | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);

  // A book remembers the furthest place read, so the reading AI knows where the spoilers start.
  // A page counts once it has stayed on screen a while, so scrolling past it doesn't.
  const reading = notebook?.data.reading;
  const readIndex = sections && currentId ? sections.findIndex((s) => s.id === currentId) : -1;
  useEffect(() => {
    if (!reading || readIndex < 0 || advanceReached(reading, readIndex) === null) return;
    let dwell = READ_DWELL_MS;
    try {
      if (localStorage.getItem("padsync.testHooks") === "1") {
        const n = Number(localStorage.getItem("padsync.testReadDwellMs"));
        if (Number.isFinite(n) && n >= 0) dwell = n;
      }
    } catch { /* storage blocked */ }
    const timer = setTimeout(() => {
      void updateData<NotebookData>(notebookId, (d) => (d.reading && advanceReached(d.reading, readIndex) !== null ? { ...d, reading: { ...d.reading, reached: readIndex } } : d));
    }, dwell);
    return () => clearTimeout(timer);
  }, [reading, readIndex, notebookId]);

  // Annotation packs: the PDF's page map (lib/pack.ts) says which pages are questions. "Questions only" collapses each
  // run of other pages into one bar; tapping a bar, or jumping to a page in it, opens that run.
  const [questionsOnly, setQuestionsOnlyState] = useStoredState(`padsync.questionsOnly.${notebookId}`, false);
  const [packMap, setPackMap] = useState<Map<string, PackPage>>(() => new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const items = useMemo<ColumnItem[] | null>(
    () => (questionsOnly && packMap.size && sections ? questionColumn(sections, packMap, expanded) : null),
    [questionsOnly, packMap, sections, expanded],
  );
  // What Questions only folds away right now, for the export check to say the PDF still has it.
  const hiddenSections = useMemo(() => new Set((items ?? []).flatMap((it) => (it.type === "collapsed" ? it.sections.map((s) => s.id) : []))), [items]);

  // The column of sections at screen size: each section scales itself (see SectionView), and the
  // gaps scale with them, so (client - column origin) / zoom is still a page coordinate.
  const wrapRef = useRef<HTMLDivElement>(null);
  const pinchRef = useRef<HTMLDivElement>(null); // around it, transformed during a pinch
  // sectionScale off (render flags): the old way, one transform over the whole column.
  const perSection = renderFlag("sectionScale");
  const [pageH, setPageH] = useState(0);
  const els = useRef(new Map<string, HTMLElement>());

  /** Strokes the browser's storage refused, kept on screen until a retry saves them. */
  const [unsavedInk, setUnsavedInk] = useState(0);
  const controller = useMemo(
    () =>
      new InkController(notebookId, tool, {
        onSelection: setSelection,
        onDragging: setDragging,
        onSaveError: (waiting) => setUnsavedInk(waiting),
        onTextCreate: async (sectionId, x, y) => {
          const at = controller.sectionById(sectionId)?.ink?.().opening?.locate(y);
          const tid = await addTextBox(notebookId, at?.owner || sectionId, x, at?.y ?? y);
          emitLocalText(notebookId);
          setEditingText(tid);
          void logEvent(notebookId, sectionId, "text_create", { id: tid });
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [notebookId],
  );
  // Ink goes on the active layer; a selection made on another layer is let go.
  useEffect(() => controller.setActiveLayer(layerView.activeLayerId), [controller, layerView.activeLayerId]);
  // Other devices' strokes as they are drawn (src/lib/live-ink.ts).
  useEffect(() => watchLiveInk(controller), [controller]);
  // Harness hook (scripts/two-device/native-harness.mjs), on only when this browser's
  // `padsync.testHooks` is "1": selects strokes by id so the harness can recolour, resize and move
  // them through the controller's own lasso edits, as the lasso circle would.
  useEffect(() => {
    let on = false;
    try { on = localStorage.getItem("padsync.testHooks") === "1"; } catch {}
    if (!on) return;
    const w = window as unknown as { __padsyncEditor?: unknown };
    w.__padsyncEditor = {
      controller,
      select(sectionId: string, ids: string[]) {
        const rows = controller.sectionById(sectionId)?.strokes().filter((s) => ids.includes(s.id)) ?? [];
        const box = unionBox(rows.map(strokeBox));
        if (!box) return false;
        controller.setSelection({ sectionId, ids: new Set(rows.map((r) => r.id)), box });
        return true;
      },
    };
    return () => { delete w.__padsyncEditor; };
  }, [controller]);
  // A stroke erased elsewhere takes its live copy with it, even one still waiting for the saved stroke.
  useEffect(() => onActivity((e) => {
    if (e.notebookId === notebookId && e.erased?.length) controller.dropRemote(e.erased);
  }), [controller, notebookId]);
  // Long notebooks mount only the sections near the screen (PS-107, src/lib/section-window.ts):
  // `els` holds every section's slot, for where it is; `sectionEls` the mounted sections, for
  // what's on them (copying an image, the lasso circle).
  const sectionEls = useRef(new Map<string, HTMLElement>());
  // Each slot's last measured height, in notebook units (written by SectionSlot, never rendered from).
  const [slotHeights] = useState(() => new Map<string, number>());
  const [near, setNear] = useState<ReadonlySet<string> | null>(null);
  const nearRef = useRef(new Set<string>());
  // Edit my note, from an evidence flag beside the page (EvidenceFlags).
  useEffect(() => {
    const open = (e: Event) => { const id = (e as CustomEvent<{ id: string }>).detail?.id; if (id) setEditingText(id); };
    window.addEventListener(EDIT_TEXTBOX_EVENT, open);
    return () => window.removeEventListener(EDIT_TEXTBOX_EVENT, open);
  }, []);
  const editingTextRef = useRef(editingText);
  useLayoutEffect(() => { editingTextRef.current = editingText; }, [editingText]);
  const windowObserver = useRef<IntersectionObserver | null>(null);
  const observeSlots = useCallback((): IntersectionObserver | null => {
    if (windowObserver.current || typeof IntersectionObserver === "undefined") return windowObserver.current;
    windowObserver.current = new IntersectionObserver((entries) => {
      const next = nearRef.current;
      // Never unmount a page mid-stroke or mid-typing: it would drop the stroke or the text box.
      const hold = controller.isDrawing() || editingTextRef.current !== null;
      let changed = false;
      for (const e of entries) {
        const sid = (e.target as HTMLElement).dataset.sectionSlot;
        if (!sid) continue;
        if (e.isIntersecting && !next.has(sid)) { next.add(sid); changed = true; }
        else if (!e.isIntersecting && next.has(sid) && !hold) { next.delete(sid); changed = true; }
      }
      if (changed) setNear(new Set(next));
      else setNear((was) => was ?? new Set(next));
    }, { rootMargin: `${WINDOW_MARGIN_PX}px 0px` });
    return windowObserver.current;
  }, [controller]);
  useEffect(() => () => { windowObserver.current?.disconnect(); windowObserver.current = null; }, []);
  const registerSlot = useCallback((sid: string, el: HTMLElement | null) => {
    const prev = els.current.get(sid);
    if (prev && prev !== el) observeSlots()?.unobserve(prev);
    if (el) {
      els.current.set(sid, el);
      observeSlots()?.observe(el);
    } else {
      els.current.delete(sid);
      nearRef.current.delete(sid);
    }
  }, [observeSlots]);

  const sidebarW = variant === "sidebar" ? sidebarWidth(sidebarOpen, quiet) : 0;
  const layout = useLayoutMode(sidebarW);
  const panelWidth = isIpad ? 360 : layout.width;
  // The drawing layout hides the panel; opening it from there splits the window in half.
  const panelShown = isIpad ? panelOpen : panelWidth > 0;
  const openPanel = () => {
    if (isIpad) setPanelOpen(true);
    if (!isIpad && layout.mode === "drawing") layout.setMode("half");
  };
  const togglePanel = () => {
    if (isIpad) setPanelOpen(!panelOpen);
    else layout.setMode(panelShown ? "drawing" : "half");
  };
  // What covers the window around the page, and where the page sits so every part of it can be
  // panned clear of the header, the tools and the side panel (see notebook-viewport).
  const floating = railFloats(rail);
  const railInset = railThickness(rail, RAIL_INSET);
  const insets = useMemo(
    () => overlayInsets({ kind, sidebarOpen, quiet, panelWidth: panelShown ? panelWidth : 0, railDock: rail.dock, railFloating: floating, railInset }),
    [kind, sidebarOpen, quiet, panelShown, panelWidth, rail.dock, floating, railInset],
  );
  const topInset = insets.top;
  const controlsBottom = isIpad ? 72 : topInset;
  const column = columnLayout(viewport.w, PAGE_WIDTH * zoom, insets, gutter);
  const vpad = verticalPadding(insets, gutter);
  // What a pinch needs to work out the scroll limits at its new zoom.
  const geometry = useRef({ viewportW: viewport.w, insets, gutter });
  useLayoutEffect(() => {
    geometry.current = { viewportW: viewport.w, insets, gutter };
  }, [viewport.w, insets, gutter]);
  useLayoutEffect(() => {
    controller.configure(tool, zoom);
    controller.setLassoMode(lasso.mode);
    controller.setLassoShape(lasso.shape);
  }, [controller, tool, zoom, lasso.mode, lasso.shape]);
  useEffect(
    () =>
      registerDebugProbe("Editor", () => ({
        zoom: Math.round(controller.zoom * 100) / 100,
        tool: controller.tool.kind,
        drawing: controller.isDrawing(),
        selected: controller.selection?.ids.size ?? 0,
        liveCopies: controller.remoteIds().join(",") || "none",
        sections: els.current.size,
        mounted: sectionEls.current.size,
        undo: controller.undo.canUndo,
        scrollY: Math.round(window.scrollY),
        scrollX: Math.round(window.scrollX),
        pageHeight: document.documentElement.scrollHeight,
        pageWidth: document.documentElement.scrollWidth,
        panelOpen: panelShown,
        sidebarOpen: variant === "sidebar" ? sidebarOpen : null,
        insets: `${insets.top} ${insets.right} ${insets.bottom} ${insets.left}`,
      })),
    [controller, panelShown, sidebarOpen, variant, insets],
  );

  const undoState = useSyncExternalStore(
    (fn) => controller.undo.subscribe(fn),
    () => `${controller.undo.canUndo}:${controller.undo.canRedo}`,
    () => "false:false",
  );
  const [canUndo, canRedo] = undoState.split(":").map((v) => v === "true");

  // The tool before the current one, for the "previous tool" gesture.
  const previousKind = useRef<ToolState["kind"]>("pen");
  const setTool = useCallback(
    (t: ToolState) => {
      // Picking the lasso again switches its shape (free loop or rectangle).
      if (t.kind === "lasso" && tool.kind === "lasso" && JSON.stringify(t) === JSON.stringify(tool)) {
        setLasso({ ...lasso, shape: lasso.shape === "rect" ? "free" : "rect" });
        return;
      }
      if (t.kind !== tool.kind) {
        controller.setSelection(null);
        previousKind.current = tool.kind;
      }
      setToolState(t);
      // Log tool and colour picks, not every step of a pen-feel slider.
      const color = t.kind === "highlighter" ? t.hlColor : t.penColor;
      if (t.kind !== tool.kind || color !== (tool.kind === "highlighter" ? tool.hlColor : tool.penColor)) {
        void logEvent(notebookId, null, "tool", { kind: t.kind, color });
      }
    },
    [controller, notebookId, setToolState, tool, lasso, setLasso],
  );

  const undo = useCallback(async () => {
    const label = await controller.undo.undo();
    if (label) void logEvent(notebookId, null, "undo", { label });
  }, [controller, notebookId]);
  const redo = useCallback(async () => {
    const label = await controller.undo.redo();
    if (label) void logEvent(notebookId, null, "redo", { label });
  }, [controller, notebookId]);

  // A callback ref: the overlay canvas only mounts once the notebook has loaded, after the
  // controller's mount effects have already run.
  const liveCanvas = useRef<HTMLCanvasElement>(null);
  const liveRef = useCallback((c: HTMLCanvasElement | null) => {
    liveCanvas.current = c;
    controller.attachLive(c);
  }, [controller]);
  useEffect(() => {
    const onResize = () => controller.resizeLive();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [controller]);

  // Switching apps, Slide Over or a system gesture can swallow the Pencil's pointerup.
  useEffect(() => {
    const end = () => controller.endGesture();
    const vis = () => document.visibilityState === "hidden" && end();
    window.addEventListener("blur", end);
    window.addEventListener("pagehide", end);
    document.addEventListener("visibilitychange", vis);
    return () => {
      window.removeEventListener("blur", end);
      window.removeEventListener("pagehide", end);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [controller]);

  useEffect(() => {
    void logEvent(notebookId, null, "open", { device: kind });
    const vis = () => void logEvent(notebookId, null, "visibility", { state: document.visibilityState });
    document.addEventListener("visibilitychange", vis);
    return () => document.removeEventListener("visibilitychange", vis);
  }, [notebookId, kind]);

  // --- zoom: pinch, ctrl+wheel and reset all go through pinchPlacement, so the point under the
  //     fingers/cursor stays put as far as the pan limits at the new zoom allow ------------------
  /** The column and window now, for a zoom about the client point `anchor`. */
  const measureZoom = useCallback(
    (anchor: [number, number]): PinchStart | null => {
      const outer = pinchRef.current;
      const wrap = wrapRef.current;
      if (!outer || !wrap) return null;
      const rect = outer.getBoundingClientRect();
      // With sections scaled one by one, the "Blank page" button at the end keeps its size.
      const fixed = perSection ? ((wrap.lastElementChild as HTMLElement | null)?.offsetHeight ?? 0) : 0;
      const below = parseFloat(getComputedStyle(outer).marginBottom) || 0;
      return {
        zoom: controller.zoom,
        left: rect.left,
        top: rect.top,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        contentHeight: rect.bottom + window.scrollY + below,
        viewportH: window.innerHeight,
        scaledHeight: rect.height - fixed,
        anchor,
        ...geometry.current,
      };
    },
    [controller, perSection],
  );

  // The new zoom and scroll land in one frame, so the page never paints at the old zoom first.
  const commitZoom = useCallback(
    (placed: PinchPlacement, from: number) => {
      flushSync(() => setZoom(placed.zoom));
      window.scrollTo(placed.scrollX, placed.scrollY);
      if (placed.zoom !== from) void logEvent(notebookId, null, "zoom", { zoom: placed.zoom });
    },
    [notebookId],
  );

  const resetZoom = (value?: number) => {
    const z = value ?? (isIpad ? 1 : fitZoom(viewport.w, insets, gutter, PAGE_WIDTH));
    const start = measureZoom([0, 0]);
    if (!start) return;
    // Keeps the page's left edge and the line just under the header where they are.
    const at: [number, number] = [start.left, topInset + 10];
    commitZoom(pinchPlacement({ ...start, anchor: at }, z / start.zoom, at), start.zoom);
  };

  // Trackpad pinch on the Mac arrives as ctrl+wheel.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const at: [number, number] = [e.clientX, e.clientY];
      const start = measureZoom(at);
      if (!start) return;
      const placed = pinchPlacement(start, Math.exp(-e.deltaY * 0.01), at);
      if (placed.zoom !== start.zoom) commitZoom(placed, start.zoom);
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [measureZoom, commitZoom]);

  // --- finger gestures (taps, double taps, press and hold), each doing what Settings says ----
  const [gestures] = useGestureBindings();
  const [tuning] = useGestureTuning();
  const [gestureNote, setGestureNote] = useState<{ text: string; n: number } | null>(null);
  // The ring that fills under a finger while a press and hold counts down. Its own component and
  // store, so a finger starting to scroll doesn't re-render the editor.
  const holdRing = useMemo(() => new HoldRingStore(), []);
  const runGesture = useRef<(g: GestureKind, at: GestureAt) => void>(() => {});
  const gestureBound = useRef<(g: GestureKind) => boolean>(() => false);
  const gestureAction = useRef<(g: GestureKind) => GestureAction>(() => "none");
  const gestureTuning = useRef(tuning);
  /** A lasso action still working, shown on the selection's pill. */
  const [lassoBusy, setLassoBusy] = useState<string | null>(null);
  const note = useCallback((text: string) => setGestureNote((prev) => (gestureTuning.current.showNote ? { text, n: (prev?.n ?? 0) + 1 } : null)), []);

  // Says which lasso shape picking the lasso again switched to.
  const shownShape = useRef(lasso.shape);
  useEffect(() => {
    if (shownShape.current === lasso.shape) return;
    shownShape.current = lasso.shape;
    note(lasso.shape === "rect" ? "Rectangle lasso" : "Lasso");
  }, [lasso.shape, note]);

  // --- the prompt menu: ready-made chat prompts in a circle, from the toolbar or a gesture ----
  const studyPrompts = usePrompts();
  // A book in reading mode has the reading prompts instead (src/lib/reading.ts).
  // A timed paper being sat: no prompts, hints or AI help until it's submitted (FT-023).
  const prompts = isActiveTimedExam(notebook?.data.exam) ? [] : notebook?.data.reading?.companion ? READING_PROMPTS : studyPrompts;
  const [promptFan, setPromptFanState] = useState<FanState | null>(null);
  // Touch handlers read the fan before React has re-rendered it.
  const promptFanRef = useRef<FanState | null>(null);
  const setPromptFan = useCallback((f: FanState | null) => {
    promptFanRef.current = f;
    setPromptFanState(f);
  }, []);
  const closePromptFan = useCallback(() => setPromptFan(null), [setPromptFan]);
  /** Opens the side panel if it is closed and hands the prompt to the chat (see prompts.ts). */
  // A prompt that records a voice message first: the recorder bar is up while it is set.
  const [recording, setRecording] = useState<ChatPrompt | null>(null);
  const closeRecorder = useCallback(() => setRecording(null), []);
  const sendPrompt = (pr: ChatPrompt, audio?: Blob) => {
    if (pr.voice && !audio) return setRecording(pr);
    if (!panelShown) openPanel();
    queuePrompt(notebookId, pr, audio);
    note(audio ? `Sent: ${pr.label}` : pr.send ? `Asked: ${pr.label}` : `${pr.label}: finish it in the chat`);
  };
  // Set each render below, for the touch handlers.
  const promptMenu = useRef<{ open: (at: [number, number], sticky: boolean) => FanState | null; pick: (key: string) => void }>({ open: () => null, pick: () => {} });
  useLayoutEffect(() => {
    gestureBound.current = (g) => gestures[g] !== "none";
    gestureAction.current = (g) => gestures[g];
    gestureTuning.current = tuning;
    promptMenu.current = {
      open: (at, sticky) => {
        if (!prompts.length) {
          note("No prompts: add some in toolbar settings → Prompts");
          return null;
        }
        const f = fanAt(promptItems(prompts), at, sticky, topInset);
        setPromptFan(f);
        return f;
      },
      pick: (key) => {
        const pr = prompts.find((x) => x.id === key);
        if (pr) sendPrompt(pr);
      },
    };
    runGesture.current = (g, at) => {
      const action = gestures[g];
      if (action === "none" || action === "lassoHold") return;
      // Around the tap, open to be tapped.
      if (action === "promptMenu") return void promptMenu.current.open([at.x, at.y], true);
      if (action === "undo") void undo();
      else if (action === "redo") void redo();
      else if (action === "previousTool") setTool({ ...tool, kind: previousKind.current === tool.kind ? "pen" : previousKind.current });
      else if (action === "togglePanel") togglePanel();
      else if (action === "resetZoom") resetZoom();
      else setTool({ ...tool, kind: action.slice(5) as ToolState["kind"] });
      // A short note of what the gesture did, so a stray tap is noticed.
      const text = action === "previousTool" ? actionLabel(`tool:${previousKind.current === tool.kind ? "pen" : previousKind.current}`) : actionLabel(action);
      note(text);
    };
  });
  useEffect(() => {
    if (!gestureNote) return;
    const t = setTimeout(() => setGestureNote(null), 900);
    return () => clearTimeout(t);
  }, [gestureNote]);

  // --- touch: Pencil never scrolls; one finger scrolls natively; two fingers pinch/pan; finger
  //     taps and holds go to the gesture recognizer -----------------------------------------
  useEffect(() => {
    // Until the fingers spread or close by PINCH_DEAD_ZONE a two-finger drag only pans, so a pan
    // keeps the zoom exact; past it the scale carries on smoothly from 1.
    // `moved`: how far the point between the fingers has travelled, to tell a pan from a tap.
    // `ids`: the two fingers it follows; another pair means starting over from where they are.
    let pinch: { ids: [number, number]; d0: number; zooming: boolean; start: PinchStart; placed: PinchPlacement | null; moved: number } | null = null;
    // Two or more fingers are or were down in this touch: its lifts are ours, not Safari's.
    let multi = false;
    // The finger drawing a lasso after a press and hold, by touch identifier.
    let lens: ReturnType<typeof createLassoLens> | undefined;
    let lassoFinger: number | null = null;
    // The finger pointing into the prompt menu after a press and hold, where it pressed, and how
    // far it has gone.
    let promptFinger: { id: number; x: number; y: number; far: number } | null = null;
    const endPromptFinger = (lifted: boolean) => {
      if (!promptFinger) return;
      const { far } = promptFinger;
      promptFinger = null;
      const f = promptFanRef.current;
      if (!f) return;
      // Lifted pointing at a prompt: send it. Lifted without moving: leave it open to be tapped.
      if (lifted && f.hot >= 0) {
        setPromptFan(null);
        promptMenu.current.pick(f.items[f.hot].key);
      } else if (lifted && far <= gestureTuning.current.slop) setPromptFan({ ...f, sticky: true });
      else setPromptFan(null);
    };
    const gesture = new GestureRecognizer({
      emit: (g, at) => {
        if (g === "fingerHold") holdRing.set(null);
        if (g === "fingerHold" && gestureAction.current(g) === "lassoHold") {
          if (controller.beginFingerLasso(at.x, at.y)) {
            lassoFinger = at.id;
            if (lasso.lens && liveCanvas.current) {
              lens = createLassoLens(lasso.lensSize, lasso.lensZoom, liveCanvas.current);
              lens.move(at.x, at.y);
            }
            note("Lasso");
          }
          return;
        }
        if (g === "fingerHold" && gestureAction.current(g) === "promptMenu") {
          if (promptMenu.current.open([at.x, at.y], false)) promptFinger = { id: at.id, x: at.x, y: at.y, far: 0 };
          return;
        }
        runGesture.current(g, at);
      },
      onPageTap: () => {
        if (controller.selection) controller.setSelection(null);
      },
      isBound: (g) => gestureBound.current(g),
      tuning: () => gestureTuning.current,
      onHold: (state, at) => holdRing.set(state === "start" ? { x: at.x, y: at.y, n: performance.now() } : null),
    });
    const endLasso = (cancel: boolean) => {
      if (lassoFinger === null) return;
      lens?.remove();
      lens = undefined;
      lassoFinger = null;
      controller.endFingerLasso(cancel);
    };
    const points = (list: Touch[]): TouchPoint[] => list.map((t) => ({ id: t.identifier, x: t.clientX, y: t.clientY }));

    const direct = (list: TouchList) => [...list].filter((t) => t.touchType !== "stylus");
    const mid = (a: Touch, b: Touch): [number, number] => [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];
    const dist = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    const onStart = (e: TouchEvent) => {
      const target = e.target as HTMLElement;
      if ([...e.touches].some((t) => t.touchType === "stylus")) {
        gesture.pencil(performance.now());
        if (target.closest(".ink-surface, .ink-grab")) e.preventDefault();
        return;
      }
      const fingers = direct(e.touches);
      // A second finger while lassoing means a pinch or pan, not a selection: drop the lasso.
      if (lassoFinger !== null && fingers.length > 1) endLasso(true);
      if (promptFinger && fingers.length > 1) endPromptFinger(false);
      // One-finger gestures count on the page, not on its controls, a selection (a finger drags
      // that) or a text box being typed in.
      const onPage = !!target.closest(".ink-surface") && !target.closest("textarea, input, [contenteditable]");
      gesture.start(points(fingers), performance.now(), onPage);
      if (fingers.length > 1) multi = true;
      if (fingers.length === 2 && !controller.isDrawing()) beginPinch(fingers[0], fingers[1]);
    };

    const beginPinch = (a: Touch, b: Touch) => {
      const start = measureZoom(mid(a, b));
      pinch = start ? { ids: [a.identifier, b.identifier], d0: dist(a, b), zooming: false, start, placed: null, moved: 0 } : null;
    };
    /** Ends the pinch where it is: the preview comes off and, if it really pinched or panned, lands. */
    const endPinch = () => {
      if (!pinch) return;
      const { placed, start, zooming, moved } = pinch;
      pinch = null;
      const wrap = pinchRef.current;
      if (wrap) wrap.style.transform = "";
      // In the same frame the transform comes off, so the page never paints back at the old zoom.
      // Fingers that only wobbled (a two-finger tap) leave the page where it was.
      if (placed && (zooming || moved > gestureTuning.current.slop)) commitZoom(placed, start.zoom);
    };

    const onMove = (e: TouchEvent) => {
      if ([...e.touches].some((t) => t.touchType === "stylus")) {
        if ((e.target as HTMLElement).closest(".ink-surface, .ink-grab")) e.preventDefault();
        return;
      }
      const fingers = direct(e.touches);
      if (promptFinger) {
        const pf = promptFinger;
        const f = fingers.find((t) => t.identifier === pf.id);
        const fan = promptFanRef.current;
        if (f && fan) {
          e.preventDefault();
          const dx = f.clientX - pf.x;
          const dy = f.clientY - pf.y;
          pf.far = Math.max(pf.far, Math.hypot(dx, dy));
          const next = pointAt(fan, dx, dy);
          if (next !== fan) setPromptFan(next);
          return;
        }
      }
      if (lassoFinger !== null) {
        const f = fingers.find((t) => t.identifier === lassoFinger);
        if (f) {
          // The held finger draws the lasso; the page must not scroll under it.
          e.preventDefault();
          controller.extendFingerLasso(f.clientX, f.clientY);
          lens?.move(f.clientX, f.clientY);
          return;
        }
      }
      gesture.move(points(fingers));
      if (!pinch || fingers.length !== 2) return;
      e.preventDefault();
      // A finger swapped mid-pinch: carry on from the new pair, not the old pair's distance.
      if (!fingers.every((f) => pinch!.ids.includes(f.identifier))) {
        endPinch();
        beginPinch(fingers[0], fingers[1]);
        if (!pinch) return;
      }
      const [a, b] = fingers;
      const d = dist(a, b);
      if (!pinch.zooming && Math.abs(d / pinch.d0 - 1) > PINCH_DEAD_ZONE) {
        pinch.zooming = true;
        pinch.d0 = d;
        // Zooming: this touch is no longer a two-finger tap (which would undo).
        gesture.consume();
      }
      const { start } = pinch;
      const m = mid(a, b);
      pinch.moved = Math.max(pinch.moved, Math.hypot(m[0] - start.anchor[0], m[1] - start.anchor[1]));
      const placed = (pinch.placed = pinchPlacement(start, pinch.zooming ? d / pinch.d0 : 1, m));
      // Drawn exactly where the commit will put the page, scroll limits included. Measured from
      // where the column sits now, in case Safari scrolled the window before the pinch took over.
      const x = placed.left - (start.left + start.scrollX - window.scrollX);
      const y = placed.top - (start.top + start.scrollY - window.scrollY);
      const wrap = pinchRef.current!;
      wrap.style.transformOrigin = "0 0";
      wrap.style.transform = `translate(${x}px, ${y}px) scale(${placed.zoom / start.zoom})`;
    };

    const onEnd = (e: TouchEvent) => {
      const fingers = direct(e.touches);
      if (pinch && fingers.length < 2) endPinch();
      // Two quick two-finger taps look to Safari like a double tap, which it answers by scrolling
      // the tapped section to the top of the screen. Taking the lifts of a multi-finger touch for
      // ourselves stops that; there is no click to lose, as more than one finger never makes one.
      if (multi && e.cancelable) e.preventDefault();
      if (!fingers.length) multi = false;
      // Lifting the lasso finger selects what it circled.
      if (lassoFinger !== null && !fingers.some((t) => t.identifier === lassoFinger)) endLasso(e.type === "touchcancel");
      if (promptFinger && !fingers.some((t) => t.identifier === promptFinger!.id)) endPromptFinger(e.type !== "touchcancel");
      if (e.type === "touchcancel") gesture.cancel();
      else gesture.end(points(fingers), performance.now());
    };

    const opts = { passive: false } as const;
    // The app went to the background or lost focus mid-touch: its touchend may never come, so
    // drop whatever the touch was doing rather than leave a pinch preview or a fan hanging.
    const interrupt = () => {
      gesture.cancel();
      endLasso(true);
      endPromptFinger(false);
      if (pinch && pinchRef.current) pinchRef.current.style.transform = "";
      pinch = null;
      multi = false;
    };
    const onVisibility = () => { if (document.hidden) interrupt(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", interrupt);
    window.addEventListener("pagehide", interrupt);
    window.addEventListener("touchstart", onStart, opts);
    window.addEventListener("touchmove", onMove, opts);
    window.addEventListener("touchend", onEnd, opts);
    window.addEventListener("touchcancel", onEnd);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", interrupt);
      window.removeEventListener("pagehide", interrupt);
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
      gesture.dispose();
      endLasso(true);
      endPromptFinger(false);
    };
  }, [controller, measureZoom, commitZoom, note, holdRing, setPromptFan, lasso.lens, lasso.lensSize, lasso.lensZoom]);

  // --- copying and pasting -------------------------------------------------------------------
  // A clipboard image (⌘V) or copied ink and images (Copy, ⌘C then ⌘V) go where the pointer is over
  // the page, selected so they can be moved straight away; with the pointer off the page, or after
  // the lasso's Copy, a click (or tap) on the page places them (src/lib/page-images.ts).
  type Picture = { src: string; width: number; height: number };
  const [pasting, setPasting] = useState<Picture | "ink" | null>(null);
  const pointerAt = useRef<[number, number] | null>(null);
  /** Pastes at a point in the window; false when no page is there. */
  const pasteAt = useCallback(
    (clientX: number, clientY: number, what: Picture | "ink") => {
      for (const [sid, el] of els.current) {
        const r = el.getBoundingClientRect();
        if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) continue;
        const sec = controller.sectionById(sid);
        if (!sec) return false;
        const [x, y] = toLocal(clientX, clientY, r, controller.zoom);
        void (what === "ink" ? controller.pasteClip(sec, x, y) : controller.pasteImage(sec, x, y, what));
        return true;
      }
      return false;
    },
    [controller],
  );
  useEffect(() => {
    // Only a hovering mouse or Pencil says where it is; a finger's last touch doesn't count.
    const onMove = (e: PointerEvent) => {
      pointerAt.current = e.pointerType === "touch" ? null : [e.clientX, e.clientY];
    };
    const onLeave = () => (pointerAt.current = null);
    window.addEventListener("pointermove", onMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, []);
  const placeOrAsk = useCallback(
    (what: Picture | "ink") => {
      const at = pointerAt.current;
      if (!at || !pasteAt(at[0], at[1], what)) setPasting(what);
    },
    [pasteAt],
  );
  useEffect(() => {
    const editable = (t: HTMLElement) => t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable;
    const onCopy = (e: ClipboardEvent) => {
      if (editable(e.target as HTMLElement) || !controller.copySelection()) return;
      // A marker on the system clipboard, so a later ⌘V pastes this ink rather than an older image.
      e.clipboardData?.setData("text/plain", INK_MARK);
      e.preventDefault();
      note("Copied");
    };
    const onPaste = (e: ClipboardEvent) => {
      if (editable(e.target as HTMLElement)) return;
      if (e.clipboardData?.getData("text/plain") === INK_MARK && InkController.clipboard) {
        e.preventDefault();
        return placeOrAsk("ink");
      }
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
      if (!file) return;
      e.preventDefault();
      void encodeImage(file).then((pic) => (pic ? placeOrAsk(pic) : note("That image is too large to paste")));
    };
    window.addEventListener("copy", onCopy);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("copy", onCopy);
      window.removeEventListener("paste", onPaste);
    };
  }, [controller, note, placeOrAsk]);
  useEffect(() => {
    if (!pasting) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest("[data-paste-bar]")) return;
      if (!pasteAt(e.clientX, e.clientY, pasting)) return;
      e.preventDefault();
      e.stopPropagation();
      setPasting(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPasting(null);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [pasting, pasteAt]);

  /** The lasso's actions beyond moving it: from the lasso circle or the bar over a selection. */
  const lassoAction = useCallback(
    (a: LassoAction) => {
      const sel = controller.selection;
      if (!sel) return;
      const k = 1 + lasso.step / 100;
      if (a === "delete") void controller.deleteSelection();
      else if (a === "duplicate") {
        const sec = controller.sectionById(sel.sectionId);
        if (sec) void controller.duplicateSelection(sec);
      } else if (a === "bigger") void controller.scaleSelection(k);
      else if (a === "smaller") void controller.scaleSelection(1 / k);
      else if (a === "copy") {
        if (!controller.copySelection()) return;
        void navigator.clipboard?.writeText(INK_MARK).catch(() => {});
        controller.setSelection(null);
        setPasting("ink");
      } else if (a === "crop") {
        const c = controller.cropCandidate();
        if (c) setCropping({ sectionId: c.sectionId, imageId: c.row.id, initial: c.keep });
      }
      else if (a === "card") {
        // A review card on the mistake in the selected ink (FT-018).
        const section = sections?.find((x) => x.id === sel.sectionId);
        const el = sectionEls.current.get(sel.sectionId);
        const strokes = selectedInk(sel, controller.sectionById(sel.sectionId)?.strokes() ?? []);
        const box = sel.box;
        if (!section || !el || !strokes) return note("Select some handwriting first");
        note("Drafting a card from your working…");
        void cropPng(section, el, box, 1.5, {}, 16)
          .then(shrinkCrop)
          .then((src) => {
            if (!src) throw new Error("That selection is too large for a card. Select less.");
            return startMistakeCard(section, strokes, box, src);
          })
          .then((id) => { controller.setSelection(null); setMistakeDraft({ id, mine: true }); })
          .catch((e) => note((e as Error).message));
      }
      else if (a === "copyImage") {
        const box = sel.area ?? sel.bounds;
        const section = sections?.find((x) => x.id === sel.sectionId);
        const el = sectionEls.current.get(sel.sectionId);
        if (!box || !section || !el) return;
        // Said at once: on a dense or PDF page the picture takes a moment (performance plan 2.8).
        setLassoBusy("Copying…");
        const png = cropPng(section, el, box);
        // Safari wants the clipboard item made inside the click, holding a promise.
        void navigator.clipboard?.write([new ClipboardItem({ "image/png": png })]).catch(() => {});
        void png.then(encodeImage).finally(() => setLassoBusy(null)).then((pic) => {
          if (!pic) return note("That area is too large to copy");
          controller.setSelection(null);
          // Taken from a padSync HTML page: it goes straight onto the pad beside it, to annotate.
          const html = section.data.html;
          const sec = controller.sectionById(section.id);
          if (html && sec && box.minX < htmlPx(html)) {
            const at = besidePage(pic, htmlPx(html), box.minY);
            void controller.pasteImage(sec, at.x, at.y, at.picture);
            return note("Pasted beside the page");
          }
          setPasting(pic);
        }).catch(() => note("Couldn't copy that area"));
      }
    },
    [controller, lasso.step, note, sections],
  );
  const cropDone = useCallback(
    (keep: Box | null) => {
      setCropping(null);
      if (!cropping || !keep) return;
      void controller.cropImageTo(cropping.sectionId, cropping.imageId, keep).then((n) => note(n ? "Cropped the image" : "Nothing cropped"));
    },
    [controller, cropping, note],
  );
  // The frame goes with the selection it was opened from (undo, a tool change, another lasso).
  if (cropping && selection?.sectionId !== cropping.sectionId) setCropping(null);
  const canLasso = useCallback(
    (a: LassoAction) => (a === "copyImage" ? !!(controller.selection?.area ?? controller.selection?.bounds)
      : a === "crop" ? !!controller.cropCandidate()
      : a === "card" ? !!selectedInk(controller.selection, controller.selection ? controller.sectionById(controller.selection.sectionId)?.strokes() ?? [] : [])
      : true),
    [controller],
  );

  // --- keyboard (Mac) ---------------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "TEXTAREA" || t.tagName === "INPUT") return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        void (e.shiftKey ? redo() : undo());
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const map: Record<string, ToolState["kind"]> = { p: "pen", h: "highlighter", e: "eraser", l: "lasso", t: "text" };
      const k = map[e.key.toLowerCase()];
      if (k) setTool({ ...tool, kind: k });
      if (e.key === "\\" && variant === "sidebar") setSidebarOpen(!sidebarOpen);
      if ((e.key === "Backspace" || e.key === "Delete") && controller.selection) void controller.deleteSelection();
      if (e.key === "Escape") controller.setSelection(null);
    };
    // iPadOS system undo/redo (Pencil Pro squeeze scrubber, three-finger swipe, the shortcut
    // bar) arrives as beforeinput history events rather than keydown.
    const onBeforeInput = (e: InputEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "TEXTAREA" || t.tagName === "INPUT") return;
      if (e.inputType === "historyUndo") {
        e.preventDefault();
        void undo();
      } else if (e.inputType === "historyRedo") {
        e.preventDefault();
        void redo();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeinput", onBeforeInput, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeinput", onBeforeInput, true);
    };
  }, [controller, undo, redo, setTool, tool, variant, sidebarOpen, setSidebarOpen]);

  // --- current section + presence ---------------------------------------------------------
  const lastPresence = useRef(0);
  const presenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentRef = useRef<string | null>(null);

  // Reopen where this device left the notebook. Saving waits until the restore is over, so the
  // scroll-to-top of a fresh mount never overwrites the saved place.
  const [savedPosition] = useState(() => readPosition(notebookId));
  const restored = useRef(false);
  /** Ends pinning the saved place on open: following the iPad moves the page on purpose. */
  const stopRestore = useRef<(() => void) | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // This device's place in its study, for another device to resume (FT-021, lib/study-session.ts).
  const publishSession = useRef((sectionId: string, offsetY: number) => { void sectionId; void offsetY; });
  useEffect(() => {
    publishSession.current = (sectionId, offsetY) => {
      void (async () => {
        const sel = controller.selection;
        // The lecture last played here in the last half hour, at its time.
        const recent = Object.entries(lecternResume.all()).sort((a, b) => b[1].at - a[1].at)[0];
        const lecture = recent && Date.now() - recent[1].at < 30 * 60_000 ? (() => { const [module, id] = recent[0].split("/"); return module && id ? { module, id, t: recent[1].t } : null; })() : null;
        publishStudySession({
          sourceDeviceKind: kind, notebookId, sectionId, offsetY,
          chatThreadId: await localChatThread(notebookId), lecture,
          selectedPassage: sel ? { sectionId: sel.sectionId, ids: [...sel.ids], box: sel.box } : null,
        });
      })();
    };
    const flush = () => void flushStudySession();
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [controller, notebookId, kind]);
  const savePosition = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const sid = currentRef.current;
    const el = sid ? els.current.get(sid) : undefined;
    if (!restored.current || !sid || !el) return;
    const offsetY = Math.round((topInset - el.getBoundingClientRect().top) / controller.zoom);
    writePosition(notebookId, { sectionId: sid, offsetY });
    publishSession.current(sid, offsetY);
  }, [controller, notebookId, topInset]);
  // A new selection is part of the session another device may resume.
  useEffect(() => {
    if (selection) savePosition();
  }, [selection, savePosition]);

  useEffect(() => {
    const flush = () => saveTimer.current && savePosition();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [savePosition]);

  const readPresence = useCallback((): PresenceData => {
    const sid = currentRef.current;
    const el = sid ? els.current.get(sid) : undefined;
    const offsetY = el ? (topInset - el.getBoundingClientRect().top) / controller.zoom : 0;
    const vh = window.innerHeight;
    const visible: { id: string; rect: DOMRect }[] = [];
    let entered = false;
    for (const [id, e] of els.current) {
      const rect = e.getBoundingClientRect();
      if (rect.bottom >= topInset && rect.top <= vh) {
        visible.push({ id, rect });
        entered = true;
      } else if (entered && rect.top > vh) {
        break;
      }
    }
    const view = viewFromRects(visible, { top: topInset, bottom: vh, left: 0, right: window.innerWidth });
    return { device: deviceId(), deviceKind: kind, sectionId: sid, offsetY: Math.round(offsetY), ...(view ? { view } : {}), at: Date.now() };
  }, [controller, kind, topInset]);
  const liveView = useMemo(() => new LiveViewSender(notebookId), [notebookId]);
  useEffect(() => () => liveView.stop(), [liveView]);

  const publishPresence = useCallback(() => {
    const data = readPresence();
    lastPresence.current = Date.now();
    // Stamped after the stored row, so a clock that stepped back since can't make the server keep the old place.
    const id = `presence-${deviceId()}`;
    void db.entities.get(id).then((prev) => putEntities([{ id, kind: "presence", notebookId, parentId: "", data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]));
  }, [readPresence, notebookId]);

  // Several short pages may fit on screen. Keep an explicit destination selected until
  // the reader scrolls, even when the last page could not reach the top.
  const jumpScroll = useRef<number | null>(null);
  const focusPage = useCallback((sid: string) => {
    if (sid === currentRef.current) return;
    currentRef.current = sid;
    setCurrentId(sid);
    void logEvent(notebookId, sid, "focus", {});
  }, [notebookId]);

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const probe = topInset + (window.innerHeight - topInset) * 0.3;
        let found: string | null = null;
        // Fast path (~95% of scroll frames): still inside the current section -> 1 DOM read.
        const curSid = currentRef.current;
        const curEl = curSid ? els.current.get(curSid) : undefined;
        if (curEl) {
          const cr = curEl.getBoundingClientRect();
          // Pages mounting around the destination settle it by a pixel, which isn't the reader scrolling.
          if (jumpScroll.current !== null && Math.abs(jumpScroll.current - window.scrollY) > 2) jumpScroll.current = null;
          if (jumpScroll.current !== null || (cr.top <= probe && cr.bottom >= probe)) found = curSid;
        }
        if (!found) {
          for (const [sid, el] of els.current) {
            if (sid === curSid) continue;
            const r = el.getBoundingClientRect();
            if (r.top <= probe && r.bottom >= probe) { found = sid; break; }
            if (r.top > probe) break;
          }
        }
        if (found) focusPage(found);
        if (restored.current) {
          if (saveTimer.current) clearTimeout(saveTimer.current);
          saveTimer.current = setTimeout(savePosition, 300);
        }
        // Only the iPad reports where it is; nothing reads a computer's presence. Each report wakes every
        // device's sync, so a following Mac or PC echoing its own scroll slowed the others down.
        if (!isIpad) return;
        if (presenceTimer.current) clearTimeout(presenceTimer.current);
        // Live follow: frames while scrolling, and the saved place once it stops. Else the saved place
        // at most every 800 ms.
        const followMs = syncConfigNow().followMs;
        if (followMs > 0) {
          liveView.update(followMs, readPresence);
          presenceTimer.current = setTimeout(publishPresence, 1000);
          return;
        }
        const wait = Math.max(0, 800 - (Date.now() - lastPresence.current));
        presenceTimer.current = setTimeout(publishPresence, wait);
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      window.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
      if (presenceTimer.current) clearTimeout(presenceTimer.current);
    };
    // the column changing (pages folded or opened) moves pages without a scroll event: look again
  }, [focusPage, publishPresence, readPresence, liveView, savePosition, sections?.length, items, isIpad, topInset]);

  const presences = useLiveQuery(() => db.entities.where("kind").equals("presence").toArray(), []) as PresenceEntity[] | undefined;
  // Dialogue mode (src/lib/dialogue.ts): on or off for the notebook, and what the listening device is doing.
  const dialogueFrameStatus = useDialogueFrame(notebookId);
  // A card the Mac's AI puts over this page (lib/page-callout.ts): floating, never part of the page.
  useEffect(() => {
    const stop = onRoomFrame((frame) => {
      const c = parsePageCallout(frame);
      if (c && (!c.notebookId || c.notebookId === notebookId)) showPageCallout(document, c, { figure: figureUrl });
    });
    return () => {
      stop();
      dismissAllPageCallouts();
    };
  }, [notebookId]);
  const dialogueStatus = freshestDialogueStatus(latestDialogueStatus(presences ?? [], notebookId), dialogueFrameStatus);
  const dialogueIsOn = dialogueOn(presences ?? [], notebookId);
  const dialoguePhase = dialogueStatus?.phase ?? (dialogueIsOn ? "listening" : "off");
  const dialogue = useMemo(
    () => ({ on: dialogueIsOn, phase: dialoguePhase, onPress: () => void pressDialogue(notebookId, dialogueIsOn, dialoguePhase) }),
    [dialogueIsOn, dialoguePhase, notebookId],
  );
  const ipad = useMemo(() => {
    const others = (presences ?? []).filter((p) => !p.deleted && p.data.deviceKind === "ipad" && p.data.device !== deviceId());
    return others.sort((a, b) => b.data.at - a.data.at)[0] ?? null;
  }, [presences]);
  // The iPad's latest live place in this notebook (live frames, below), and its place counting it: what
  // "Sent to AI" and the side panel show. Following itself uses the saved place and the live frames.
  const [liveIpad, setLiveIpad] = useState<PresenceData | null>(null);
  const ipadNow = useMemo((): PresenceEntity | null => {
    if (!liveIpad) return ipad;
    if (ipad && ipad.notebookId === notebookId && ipad.data.at > liveIpad.at) return ipad;
    return { id: `presence-${liveIpad.device}`, kind: "presence", notebookId, parentId: "", data: liveIpad, hlc: ipad?.hlc ?? "", deleted: 0, dirty: 0 } as PresenceEntity;
  }, [ipad, liveIpad, notebookId]);

  const otherId = !isIpad && ipad?.notebookId !== notebookId ? ipad?.notebookId : undefined;
  const otherNotebook = useLiveQuery(async () => {
    if (!otherId) return null;
    const row = await db.entities.get(otherId) as NotebookEntity | undefined;
    return row?.kind === "notebook" && !row.deleted ? row : null;
  }, [otherId]);

  // Clicking, scrolling or typing on the page restarts the idle clock (Settings → Notebook "Follow the
  // iPad again after"). Opening the notebook doesn't: it should go to the iPad's place at once.
  // The side panel doesn't: picking a tab, playing a clip or chatting is what the Mac is for while it
  // follows. Moving the pointer alone doesn't either, so reading with the mouse resting still follows.
  const lastInput = useRef(-Infinity);
  const [idleAt, setIdleAt] = useState(0);
  useEffect(() => {
    if (isIpad) return;
    let timer: ReturnType<typeof setTimeout>;
    const mark = (event?: Event) => {
      if (event?.target instanceof Element && event.target.closest(".side-panel, .notebook-actions, [role=status]")) return;
      lastInput.current = performance.now();
      clearTimeout(timer);
      timer = setTimeout(() => setIdleAt(performance.now()), followIdleMs());
    };
    const inputs = ["pointerdown", "wheel", "keydown", "touchstart"] as const;
    inputs.forEach((t) => window.addEventListener(t, mark, { passive: true, capture: true }));
    return () => {
      clearTimeout(timer);
      inputs.forEach((t) => window.removeEventListener(t, mark, { capture: true }));
    };
  }, [isIpad]);

  // A saved iPad report can place us inside the notebook we just opened. Switching to
  // a different notebook or overriding an explicit Resume needs a newer iPad action.
  const [openedAt] = useState(Date.now);
  const followSince = useRef(openedAt);
  const resumedPage = useRef(false);
  const loaded = sections !== undefined && notebook !== undefined;
  // Opened by Resume (Library): the chat, lecture and passage of the session come back too, and
  // what couldn't is named (FT-021). The place itself came with the saved position.
  useEffect(() => {
    if (!loaded) return;
    const r = takeRestore(notebookId);
    if (!r) return;
    resumedPage.current = !!r.sectionId;
    const timer = setTimeout(() => {
      const detail: ResumeDetail = { chatThreadId: r.chatThreadId, lecture: r.lecture, passage: r.passage };
      window.dispatchEvent(new CustomEvent(RESUME_EVENT, { detail }));
      if (r.passage) {
        const rows = controller.sectionById(r.passage.sectionId)?.strokes().filter((s) => r.passage!.ids.includes(s.id)) ?? [];
        controller.setSelection({ sectionId: r.passage.sectionId, ids: new Set(rows.map((s) => s.id)), box: r.passage.box });
      }
      const missing = restoreNotice(r);
      if (missing) showNotice({ tone: "error", message: missing });
    }, 800);
    return () => clearTimeout(timer);
  }, [loaded, notebookId, controller]);

  // Where the iPad is while this device follows it; a zoom refit lands here rather than on the line it
  // saved before the follow scroll began.
  const followTarget = useRef<{ sectionId: string; offsetY: number } | null>(null);
  const followWasOn = useRef(follow);
  /** Scrolls to where the iPad is, unless this device was used too recently or is drawing. */
  const followTo = useCallback((data: PresenceData, behavior: ScrollBehavior) => {
    if (!data.sectionId) return;
    if (performance.now() - lastInput.current < followIdleMs()) return;
    followTarget.current = { sectionId: data.sectionId, offsetY: data.offsetY };
    if (controller.isDrawing()) return;
    const el = els.current.get(data.sectionId);
    if (!el) return;
    const delta = el.getBoundingClientRect().top + data.offsetY * controller.zoom - topInset;
    if (Math.abs(delta) < 4) return;
    stopRestore.current?.();
    window.scrollBy({ top: delta, behavior });
  }, [controller, topInset]);
  useEffect(() => {
    // Turning Follow on is a request to go there now, not input to wait out.
    if (follow && !followWasOn.current) {
      lastInput.current = -Infinity;
      followSince.current = 0;
    }
    followWasOn.current = follow;
    followTarget.current = null;
    if (!isIpad && notebook && ipad && otherNotebook && otherNotebook.id === ipad.notebookId) {
      const composer = document.activeElement;
      if (shouldFollowNotebook({
        following: follow, currentId: notebookId, targetId: ipad.notebookId,
        now: Date.now(), reportedAt: ipad.data.at, openedAt: followSince.current,
        idle: performance.now() - lastInput.current >= followIdleMs(),
        composing: composer instanceof HTMLTextAreaElement && composer.matches("[data-chat-composer]") && !!composer.value,
      })) navigate(notebookId, notebook.data.title, ipad.notebookId);
    }
    if (!loaded || !follow || !ipad || ipad.notebookId !== notebookId) return;
    if (resumedPage.current && ipad.data.at < followSince.current) return;
    followTo(ipad.data, "smooth");
    // The iPad's page may arrive (or the column change) after its presence; look again when it does.
  }, [loaded, follow, ipad, notebookId, followTo, idleAt, sections, items, isIpad, notebook, otherNotebook, navigate]);

  // Live follow: the iPad's place while it scrolls (Settings → Performance "Scroll follow"). Each frame
  // scrolls straight there, without re-rendering the editor.
  const followRef = useRef(follow);
  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  // Live frames are played back smoothly (follow-smooth.ts) rather than jumped to one by one. The
  // latest one also stands in for the iPad's saved place (below), so "Sent to AI" and the side panel
  // move with the iPad instead of waiting for it to stop.
  useEffect(() => {
    if (isIpad) return;
    const smoother = new FollowSmoother({
      now: () => (clockKnown() ? serverNow() : performance.now()),
      intervalMs: () => syncConfigNow().followMs,
      toY: (s) => {
        const el = els.current.get(s.sectionId);
        return el ? el.getBoundingClientRect().top + window.scrollY + s.offsetY * controller.zoom - topInset : null;
      },
      scrollTo: (y) => {
        if (Math.abs(y - window.scrollY) < 1) return;
        stopRestore.current?.();
        window.scrollTo({ left: window.scrollX, top: y, behavior: "instant" });
      },
      paused: () => !followRef.current || controller.isDrawing() || performance.now() - lastInput.current < followIdleMs(),
    });
    // The editor re-renders for the live place at most this often; the scroll itself runs every frame.
    let pending: PresenceData | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = watchLiveView(notebookId, (data) => {
      if (!data.sectionId) return;
      followTarget.current = { sectionId: data.sectionId, offsetY: data.offsetY };
      smoother.push({ sectionId: data.sectionId, offsetY: data.offsetY, at: clockKnown() && typeof data.at === "number" ? data.at : performance.now() });
      pending = data;
      timer ??= setTimeout(() => {
        timer = null;
        setLiveIpad(pending);
      }, 100);
    });
    return () => {
      off();
      smoother.stop();
      if (timer) clearTimeout(timer);
    };
  }, [isIpad, notebookId, controller, topInset]);

  // The Mac refits its zoom when the side panel or tool sidebar changes the visible strip, keeping
  // the line at the top of the screen in place.
  const fit = isIpad ? 1 : fitZoom(viewport.w, insets, gutter, PAGE_WIDTH);
  useLayoutEffect(() => {
    if (isIpad) return;
    const entry = [...els.current].find(([, el]) => el.getBoundingClientRect().bottom > topInset);
    const offset = entry ? (topInset - entry[1].getBoundingClientRect().top) / controller.zoom : 0;
    // Once the panel or sidebar has slid into place (or straight away if nothing animates). The
    // zoom and the scroll that keeps the top line in place land in one frame, as in commitZoom.
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener("transitionend", end);
      flushSync(() => setZoom(fit));
      // Remote ink can switch the panel mode, and so the zoom, just as a follow scroll starts.
      const target = followRef.current && performance.now() - lastInput.current >= followIdleMs() ? followTarget.current : null;
      const followEl = target && els.current.get(target.sectionId);
      if (target && followEl) window.scrollBy(0, followEl.getBoundingClientRect().top + target.offsetY * fit - topInset);
      else if (entry) window.scrollBy(0, entry[1].getBoundingClientRect().top + offset * fit - topInset);
    };
    const end = (event: TransitionEvent) => { if (event.propertyName === "width") finish(); };
    window.addEventListener("transitionend", end);
    const timer = setTimeout(finish, controller.zoom === fit ? 0 : 300);
    return () => { clearTimeout(timer); window.removeEventListener("transitionend", end); };
  }, [fit, isIpad, controller, topInset]);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el || perSection) return;
    const ro = new ResizeObserver(() => setPageH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [loaded, perSection]);

  useLayoutEffect(() => {
    if (!loaded || restored.current) return;
    const target = savedPosition ? els.current.get(savedPosition.sectionId) : undefined;
    if (!savedPosition || !target || !pinchRef.current) {
      restored.current = true;
      return;
    }
    const align = () => window.scrollBy(0, target.getBoundingClientRect().top + savedPosition.offsetY * controller.zoom - topInset);
    // Sections above grow as their text and ink measure in, and the Mac refits its zoom; keep the
    // place pinned until the reader moves the page or things settle.
    const ro = new ResizeObserver(align);
    ro.observe(pinchRef.current);
    align();
    const stop = () => {
      restored.current = true;
      cleanup();
    };
    // Sections mounting as the page moves (long notebooks mount only those near the screen) resize
    // the column too: a follow must not be pulled back to the saved place.
    stopRestore.current = stop;
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const timer = setTimeout(stop, 1500);
    inputs.forEach((t) => window.addEventListener(t, stop, { passive: true, capture: true }));
    function cleanup() {
      stopRestore.current = null;
      ro.disconnect();
      clearTimeout(timer);
      inputs.forEach((t) => window.removeEventListener(t, stop, { capture: true }));
    }
    return cleanup;
  }, [loaded, savedPosition, controller, topInset]);

  // --- questions only ------------------------------------------------------------------------
  // which PDF page each section shows, as a string so ink and other section writes don't re-read the page maps
  const pdfLayout = useMemo(() => JSON.stringify((sections ?? []).flatMap((s) => (s.data.pdf ? [{ id: s.id, documentId: s.data.pdf.documentId, page: s.data.pdf.page }] : []))), [sections]);
  // Collapsing or opening pages above the one you're on would move it: note where it is first, and put it back after.
  const anchor = useRef<{ sid: string; top: number } | null>(null);
  const runEls = useRef(new Map<string, HTMLElement>());
  const keepPlace = useCallback(() => {
    const sid = currentRef.current;
    const el = sid ? els.current.get(sid) : undefined;
    anchor.current = sid && el ? { sid, top: el.getBoundingClientRect().top } : null;
  }, []);
  useEffect(() => {
    let live = true;
    void packPages(JSON.parse(pdfLayout)).then((map) => {
      if (!live) return;
      keepPlace();
      setPackMap(map);
    });
    return () => {
      live = false;
    };
  }, [pdfLayout, keepPlace]);
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a) return;
    const el = els.current.get(a.sid) ?? (items ? runEls.current.get(runOf(items, a.sid) ?? "") : undefined);
    if (el) window.scrollBy(0, el.getBoundingClientRect().top - a.top);
  }, [items]);
  type Place = { sid: string; offset?: number };
  const [previousPlace, setPreviousPlace] = useState<Place | null>(null);
  const pendingJump = useRef<Place | null>(null);
  const revealPage = useCallback(({ sid, offset }: Place) => {
    const el = els.current.get(sid);
    if (!el) return false;
    const inset = offset === undefined ? -12 : offset * controller.zoom;
    window.scrollBy({ top: el.getBoundingClientRect().top - topInset + inset, behavior: "instant" });
    jumpScroll.current = window.scrollY;
    focusPage(sid);
    return true;
  }, [controller, topInset, focusPage]);
  useLayoutEffect(() => {
    if (pendingJump.current && revealPage(pendingJump.current)) pendingJump.current = null;
  }, [items, revealPage]);
  const setQuestionsOnly = (on: boolean) => {
    keepPlace();
    setExpanded(new Set());
    setQuestionsOnlyState(on);
  };
  const toggleRun = (key: string, open: boolean) => {
    keepPlace();
    const next = new Set(expanded);
    if (open) next.add(key);
    else next.delete(key);
    setExpanded(next);
  };

  const sectionEl = useCallback((sid: string) => sectionEls.current.get(sid), []);
  const registerEl = useCallback((sid: string, el: HTMLElement | null) => {
    if (el) sectionEls.current.set(sid, el);
    else sectionEls.current.delete(sid);
  }, []);

  const jump = (sid: string, offset?: number) => {
    stopRestore.current?.();
    if (!isIpad && follow && ipadNow) setFollow(false);
    const from = currentRef.current;
    const el = from && els.current.get(from);
    if (el) setPreviousPlace({ sid: from, offset: (topInset - el.getBoundingClientRect().top) / controller.zoom });
    const place = { sid, offset };
    pendingJump.current = null;
    if (!revealPage(place)) {
      const key = items && runOf(items, sid);
      if (key) {
        pendingJump.current = place;
        setExpanded(new Set(expanded).add(key));
      }
    }
  };

  // While it loads: a page skeleton under a bar with a way back, so nobody is stranded (M-191).
  if (notebook === undefined || sections === undefined)
    return (
      <div role="status" aria-label="Loading the notebook" className="flex min-h-dvh flex-col">
        <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2">
          <Link to="/" className="btn btn-ghost btn-sm"><Icon name="back" />Library</Link>
        </div>
        <div className="mx-auto mt-8 w-full max-w-3xl flex-1 px-4">
          <div className="aspect-[1/1.3] w-full rounded-lg bg-slate-100" />
        </div>
      </div>
    );
  if (!notebook || notebook.deleted) return <Missing />;

  const current = sections.find((s) => s.id === currentId) ?? sections[0] ?? null;
  // While this Mac follows, its side panel (Material, Lecture, Study) is about the page the iPad is on,
  // even when this page hasn't scrolled there (paused by a click on the page, or not caught up yet).
  const ipadHere = !isIpad && follow && ipadNow?.notebookId === notebookId ? sections.find((s) => s.id === ipadNow.data.sectionId) : undefined;
  const panelCurrent = ipadHere ?? current;
  const showPanel = panelShown;
  const order = sections.map((s) => s.id);
  const nav: PageNavigation = {
    title: studyTitle(notebook.data), sections, current: current ? sections.indexOf(current) : 0, jump,
    label: i => pageTitle(sections[i], i, packMap) || `Page ${i + 1}`,
    returnToPlace: previousPlace && order.includes(previousPlace.sid) ? () => jump(previousPlace.sid, previousPlace.offset) : undefined,
  };
  // A page never measured yet is guessed at the median of those that were (a course's pages are
  // much alike), not its minimum: a guess too short makes the column grow under a follow.
  const typicalHeight = median(slotHeights.values());
  const mounted = mountedSections(order, near ?? initialNear(order, savedPosition?.sectionId), [
    currentId, selection?.sectionId, cropping?.sectionId, panelCurrent?.id,
    !isIpad && ipadNow?.notebookId === notebookId ? ipadNow.data.sectionId : null,
  ]);

  return (
    <div className="editor min-h-screen bg-canvas" style={{ paddingTop: vpad.top, minWidth: column.contentWidth }} data-variant={variant}>
      {unsavedInk > 0 && (
        <div role="alert" data-unsaved-ink={unsavedInk} style={{ top: controlsBottom + 12 }} className="fixed left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full bg-red-600 py-2 pl-4 pr-2 text-sm font-medium text-white shadow-lift">
          <span>Couldn&apos;t save {unsavedInk === 1 ? "1 stroke" : `${unsavedInk} strokes`}: this browser&apos;s storage is full or unavailable</span>
          <button type="button" className="rounded-full bg-white px-3 py-1 text-red-700" onClick={() => void controller.retryFailedWrites()}>Retry save</button>
        </div>
      )}
      {!isIpad && undoMove && (
        <div role="status" className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-xl bg-slate-900 px-4 py-2 text-sm text-white shadow-lift">
          <button className="font-semibold" onClick={() => { setFollow(false); undoMove.undo(); }}>Stay on {undoMove.title}</button>
        </div>
      )}
      {!isIpad && <NotebookNavigation
        nav={nav} zoom={zoom} onZoom={resetZoom}
        panelOpen={showPanel} onTogglePanel={togglePanel}
        follow={<FollowHeader follow={follow} setFollow={setFollow} ipad={ipadNow} notebookId={notebookId}
          otherNotebook={otherNotebook?.id === otherId ? otherNotebook : null} sections={sections} packMap={packMap} />}
      />}
      <Toolbar
        pages={nav}
        notebookId={notebookId}
        layout={isIpad ? undefined : layout}
        title={studyTitle(notebook.data)}
        tool={tool}
        setTool={setTool}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={undo}
        onRedo={redo}
        zoom={zoom}
        onZoomReset={() => resetZoom()}
        panelOpen={showPanel}
        onTogglePanel={togglePanel}
        questionsOnly={questionsOnly}
        onToggleQuestions={packMap.size ? () => setQuestionsOnly(!questionsOnly) : undefined}
        layers={(compact) => <LayerControl notebookId={notebookId} layers={inkLayers} view={layerView} onView={(v) => void setLayerView(notebookId, v)} compact={compact} />}
        variant={variant}
        quiet={quiet}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        rail={rail}
        setRail={setRail}
        rightInset={showPanel ? panelWidth : 0}
        prompts={prompts}
        onPrompt={sendPrompt}
        dialogue={dialogue}
      />
      <DialogueSubtitles on={dialogue.on} status={dialogueStatus} left={insets.left} right={insets.right} />

      {/* Ink from a replaced PDF's pages that didn't match, waiting to be placed (FT-034). */}
      {!isIpad && <div style={{ marginLeft: column.left, width: PAGE_WIDTH * zoom }}><PlacementTray notebookId={notebookId} sections={sections} /></div>}
      {/* Not one transform over the whole notebook: on the iPad a scaled layer that tall (300k px for
          150 sections) loses tiles, which show as black blocks, and runs Safari out of memory. */}
      {notebook.data.exam && <ExamBar topInset={controlsBottom} leftInset={insets.left} rightInset={insets.right} notebookId={notebookId} exam={notebook.data.exam} />}
      <FeedbackContext.Provider value={canRevealFeedback(notebook.data.exam)}>
      <LayerContext.Provider value={layerState}>
      <div ref={pinchRef} style={{ marginLeft: column.left, marginBottom: `max(${vpad.bottomShare * 100}vh, ${vpad.bottomMin}px)`, width: PAGE_WIDTH * zoom, ...(perSection ? {} : { height: pageH * zoom }) }}>
      <div ref={wrapRef} className="page-wrap flex flex-col" style={perSection ? { width: PAGE_WIDTH * zoom, gap: 24 * zoom } : { width: PAGE_WIDTH, gap: 24, transform: `scale(${zoom})`, transformOrigin: "0 0" }}>
        {(items ?? sections.map((section, index): ColumnItem => ({ type: "section", section, index }))).map((it) => it.type !== "section" ? (
          <RunBar
            key={`run:${it.key}:${it.type}`}
            item={it}
            width={perSection ? PAGE_WIDTH * zoom : PAGE_WIDTH}
            onToggle={() => toggleRun(it.key, it.type === "collapsed")}
            registerEl={it.type === "collapsed" ? (el) => void (el ? runEls.current.set(it.key, el) : runEls.current.delete(it.key)) : undefined}
          />
        ) : (
          <SectionSlot
            key={it.section.id}
            id={it.section.id}
            mounted={mounted.has(it.section.id)}
            scale={perSection ? zoom : 1}
            estimate={Math.max(it.section.data.minHeight, typicalHeight)}
            heights={slotHeights}
            register={registerSlot}
            topInset={topInset}
          >
          <SectionView
            section={it.section}
            index={it.index}
            controller={controller}
            zoom={zoom}
            selection={selection?.sectionId === it.section.id ? selection : null}
            draggingIds={selection?.sectionId === it.section.id ? dragging : null}
            selectionBar={!lasso.circle}
            cropping={cropping?.sectionId === it.section.id ? cropping : null}
            ipadHere={!isIpad && ipadNow?.notebookId === notebookId && ipadNow.data.sectionId === it.section.id}
            {...sentPart(contextTarget, it.section.id)}
            onCropDone={cropDone}
            onLassoAction={lassoAction}
            canLasso={canLasso}
            editingTextId={editingText}
            setEditingTextId={setEditingText}
            registerEl={registerEl}
            textMode={tool.kind === "text"}
            topInset={controlsBottom}
          />
          </SectionSlot>
        ))}
        <button
          className="mx-auto flex items-center gap-2 rounded-xl bg-white px-5 py-3 text-sm font-medium text-slate-700 shadow-card transition-colors hover:text-brand-700"
          onClick={async () => { await insertSectionAfter(notebookId, sections[sections.length - 1] ?? null, sections); emitActivity({ notebookId, source: "local", kinds: ["section"], at: Date.now() }); }}
        >
          <Icon name="plus" /> Blank page
        </button>
      </div>
      </div>
      </LayerContext.Provider>
      </FeedbackContext.Provider>

      <canvas ref={liveRef} className="pointer-events-none fixed left-0 top-0 z-[29]" />
      {pasting && (
        <div data-paste-bar style={{ top: controlsBottom + 12 }} className="fixed left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full bg-brand-600 py-2 pl-4 pr-2 text-sm font-medium text-white shadow-lift" role="status">
          {pasting !== "ink" && <img src={pasting.src} alt="" className="h-7 max-w-12 rounded object-contain" />}
          {pasting === "ink" ? "Click where to paste" : "Click where to paste the image"}
          <button className="rounded-full px-2 py-1 hover:bg-white/15" aria-label="Cancel pasting" onClick={() => setPasting(null)}>
            <Icon name="x" />
          </button>
        </div>
      )}
      <HoldRing store={holdRing} holdMs={tuning.holdMs} label={gestures.fingerHold === "lassoHold" ? "Hold to lasso" : `Hold: ${actionLabel(gestures.fingerHold)}`} />
      {lasso.circle && selection && !dragging && !cropping && (
        <LassoCircle
          topInset={topInset}
          selection={selection}
          sectionEl={sectionEl}
          zoom={zoom}
          settings={lasso}
          prompts={prompts}
          onAction={lassoAction}
          available={canLasso}
          onRecolor={(color) => void controller.recolorSelection(color)}
          // The chat's own context choice becomes the selection: that is what was asked about.
          onPrompt={(pr) => sendPrompt({ ...pr, context: pr.context === "chat" ? "selection" : pr.context })}
          onNote={note}
          busy={lassoBusy}
        />
      )}
      {mistakeDraft && <MistakeCardDraft id={mistakeDraft.id} onClose={() => setMistakeDraft(null)} />}
      {recording && <PromptRecorder key={recording.id} prompt={recording} onAudio={(audio) => sendPrompt(recording, audio)} onClose={closeRecorder} />}
      {promptFan && (
        <RadialFan
          fan={promptFan}
          label="Chat prompts"
          onPick={(item) => {
            setPromptFan(null);
            promptMenu.current.pick(item.key);
          }}
          onClose={closePromptFan}
        />
      )}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 top-[4.25rem] z-50 flex justify-center">
        {gestureNote && <span key={gestureNote.n} className="rounded-full bg-slate-900/80 px-3 py-1 text-sm font-medium text-white shadow-lift">{gestureNote.text}</span>}
      </div>

      {(showPanel || !isIpad) && (
        <SidePanel
          shown={showPanel}
          openPanel={openPanel}
          desktop={!isIpad}
          top={isIpad ? undefined : topInset}
          notebookId={notebookId}
          mode={!isIpad && layout.mode === "chat" ? "chat" : "drawing"}
          width={panelWidth}
          notebookTitle={notebook.data.title}
          hiddenSections={hiddenSections}
          aiLocked={isActiveTimedExam(notebook.data.exam)}
          undo={controller.undo}
          reading={notebook.data.reading}
          selection={selection}
          sections={sections}
          current={panelCurrent}
          sectionEl={sectionEl}
          follow={follow}
          setFollow={setFollow}
          ipad={ipadNow}
          onJump={jump}
          onTarget={setContextTarget}
          packMap={packMap}
        />
      )}
    </div>
  );
}

/** Whether a page goes with the chat's next message, and which part of it (the iPad's screen). */
function sentPart(t: ContextTarget | null, id: string): { sent: boolean; sentY0?: number; sentY1?: number } {
  if (!t?.sectionIds.includes(id)) return { sent: false };
  const slice = t.view?.slices.find((s) => s.sectionId === id);
  return slice ? { sent: true, sentY0: slice.y0, sentY1: slice.y1 } : { sent: true };
}

/** Window width in CSS px, without the vertical scrollbar where one takes up room. */
function useViewport() {
  const read = () => ({ w: typeof window === "undefined" ? 1024 : document.documentElement.clientWidth || window.innerWidth });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const update = () => setSize((prev) => {
      const next = read();
      return prev.w === next.w ? prev : next;
    });
    window.addEventListener("resize", update);
    update();
    return () => window.removeEventListener("resize", update);
  }, []);
  return size;
}

type Ring = { x: number; y: number; n: number } | null;

class HoldRingStore {
  private ring: Ring = null;
  private listeners = new Set<() => void>();
  get = () => this.ring;
  set(r: Ring) {
    if (r === this.ring) return;
    this.ring = r;
    this.listeners.forEach((fn) => fn());
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
}

/**
 * Fills over the hold time around the finger (see .hold-ring); press and hold fires as it closes.
 * Wide enough to show around a fingertip, with what the hold will do written above it.
 */
function HoldRing({ store, holdMs, label }: { store: HoldRingStore; holdMs: number; label: string }) {
  const ring = useSyncExternalStore(store.subscribe, store.get, () => null);
  if (!ring) return null;
  return (
    <div
      key={ring.n}
      aria-hidden="true"
      className="hold-ring pointer-events-none fixed z-50 flex flex-col items-center"
      style={{ left: ring.x - HOLD_RING / 2, top: ring.y - HOLD_RING / 2 - 30, width: HOLD_RING, ["--hold-ms" as string]: `${holdMs}ms` }}
    >
      <span className="mb-1.5 whitespace-nowrap rounded-full bg-slate-900/80 px-2.5 py-0.5 text-xs font-medium text-white">{label}</span>
      <svg width={HOLD_RING} height={HOLD_RING} viewBox="0 0 144 144">
        <circle cx="72" cy="72" r="60" fill="rgb(37 99 235 / 0.06)" stroke="rgb(37 99 235 / 0.22)" strokeWidth="8" />
        <circle cx="72" cy="72" r="60" fill="none" stroke="#2563eb" strokeWidth="8" strokeLinecap="round" strokeDasharray="377" transform="rotate(-90 72 72)" />
      </svg>
    </div>
  );
}
/** The hold ring's size: twice a fingertip, so the part still to fill shows around it. */
const HOLD_RING = 144;

/** "Questions only": a run of collapsed pages (tap to show them), or the bar above an opened run (tap to hide it). */
function RunBar({ item, width, onToggle, registerEl }: { item: Exclude<ColumnItem, { type: "section" }>; width: number; onToggle: () => void; registerEl?: (el: HTMLElement | null) => void }) {
  const open = item.type === "opened";
  const n = item.count;
  return (
    <button
      ref={registerEl}
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      style={{ width }}
      className={`flex items-center gap-3 rounded-xl border border-dashed px-4 text-left text-sm transition-colors pointer-coarse:py-3.5 ${open ? "border-slate-300 py-1.5 text-slate-500 hover:bg-white" : "border-slate-300 bg-white/60 py-2.5 text-slate-600 hover:border-brand-300 hover:bg-white hover:text-brand-700"}`}
    >
      <Icon name={open ? "chevronUp" : "chevronDown"} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {open ? `Hide these ${n} pages` : <><span className="font-medium">{n} {n === 1 ? "page" : "pages"} of material</span> · {item.label}</>}
      </span>
    </button>
  );
}

function median(values: Iterable<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[sorted.length >> 1] : 0;
}
