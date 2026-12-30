import { emitActivity, setInking, whenIdle } from "@/lib/activity";
import { renderFlag } from "@/lib/render-flags";
import { db, deviceId } from "@/lib/db";
import { LiveInkSender, type LiveInkView } from "@/lib/live-ink";
import { logEvent, newEntity, putEntities, setDeleted } from "@/lib/store";
import { nanoid } from "nanoid";
import { shiftRow, type PageInk } from "@/lib/page-ink";
import { cropImage, imageBox, imageElement, lassoImages, placeImage } from "@/lib/page-images";
import { PAGE_WIDTH, STROKE_STRIDE, type ImageData, type ImageEntity, type StrokeData, type StrokeEntity } from "@/lib/types";
import { isStrayDot, type Contact } from "./filters";
import { dataBox, hitStrokes, lassoStrokes, strokeBox, unionBox, type Box, type LassoMode } from "./geometry";
import { penOverrides, withOverrides, type PenParams } from "./pen-feel";
import { paintStroke, strokePath, cachedPath, seedPath } from "./render";
import { appendPoint, toLocal } from "./samples";
import { UndoStack } from "./undo";
import { DEFAULT_LAYER, onLayer } from "@/lib/layers";
import { boxMap, isCorner, mapBox, resizeBox, type Handle } from "./resize";

// Turns pointer input on a section into strokes, erasures and lasso moves. The in-progress
// gesture is drawn on one viewport-sized overlay canvas; committed ink lives in each section's
// tile canvases. Fingers are never ink (palm rejection): only pen and mouse reach here.

export type ToolKind = "pen" | "highlighter" | "eraser" | "lasso" | "text";

export interface ToolState {
  kind: ToolKind;
  penColor: string;
  penSize: number;
  hlColor: string;
  hlSize: number;
  eraserSize: number;
  /** Pen parameters changed from the defaults (pen-feel.ts). */
  pen?: Partial<PenParams>;
  /** Quick pen feel from before `pen` existed; read once to migrate saved tool state. */
  penSmoothing?: number;
  penSensitivity?: number;
}

/**
 * The parts of a PointerEvent the controller reads. Live input passes the browser's PointerEvent;
 * replay (replay.ts) passes plain objects built from a recording, so recorded writing goes through
 * exactly the same processing without synthesising DOM events.
 */
export interface InkPointer {
  type: string;
  pointerType: string;
  pointerId: number;
  button: number;
  buttons: number;
  clientX: number;
  clientY: number;
  pressure: number;
  timeStamp: number;
  altitudeAngle?: number;
  azimuthAngle?: number;
  /** Modifier keys, read while resizing the selection. */
  shiftKey?: boolean;
  altKey?: boolean;
  preventDefault(): void;
  getCoalescedEvents?(): InkPointer[];
  getPredictedEvents?(): InkPointer[];
}

/** Which controller entry point an input reached: the page surface or the selection's grab box. */
export type InputKind = "down" | "move" | "up" | "lost" | "grab";

/** The smallest a resize leaves the selection on either side (page units). */
const MIN_RESIZE = 8;

export interface SectionHandle {
  id: string;
  el: HTMLElement;
  strokes: () => StrokeEntity[];
  afterPen?: (data: StrokeData) => void;
  /** Pictures on the page (src/lib/page-images.ts); none where the page has no images. */
  images?: () => ImageEntity[];
  /** Between a row as it's kept and as it shows, on a page with lines open in it (src/lib/page-ink.ts).
   *  strokes() and images() are as they show; `shown` is null for what's folded away. */
  ink?: () => Pick<PageInk, "shown" | "stored" | "opening">;
}

export interface Selection {
  sectionId: string;
  /** Strokes and pictures. */
  ids: Set<string>;
  box: Box;
  /** A rectangle lasso's rectangle: it stays selected with or without ink in it. */
  area?: Box;
  /** The rectangle around what was drawn (the free lasso's loop, or the rectangle): what Copy
   *  image takes and Crop keeps. */
  bounds?: Box;
}

/** Copied strokes and pictures (section units), to paste elsewhere (Copy, ⌘C). */
export interface InkClip {
  strokes: StrokeData[];
  images: ImageData[];
  box: Box;
}

/** How the lasso is drawn: a free loop, or a rectangle from where it started to where it is. */
export type LassoShape = "free" | "rect";

type Gesture =
  | { type: "ink"; id: string; sec: SectionHandle; rect: DOMRect; data: StrokeData; predicted: number[]; t0: number; contact: Contact; pointerId: number; live?: LiveInkSender }
  | { type: "erase"; sec: SectionHandle; rect: DOMRect; last: [number, number]; erased: Set<string>; at: [number, number]; pointerId: number }
  | { type: "lasso"; sec: SectionHandle; rect: DOMRect; poly: number[][]; pointerId: number }
  | { type: "drag"; sec: SectionHandle; rect: DOMRect; start: [number, number]; dx: number; dy: number; strokes: StrokeEntity[]; images: ImageEntity[]; pointerId: number }
  | { type: "resize"; sec: SectionHandle; rect: DOMRect; handle: Handle; start: [number, number]; from: Box; to: Box; strokes: StrokeEntity[]; images: ImageEntity[]; pointerId: number };

/** A stroke the store refused: shown until a retry saves it under its own id. */
interface Failed {
  entity: StrokeEntity;
  path: Path2D;
  sec: SectionHandle;
}

interface Pending {
  data: StrokeData;
  /** Outline computed once at commit; redrawn every frame until the tile has painted it. */
  path: Path2D;
  sec: SectionHandle;
  until: number;
}

export interface ControllerCallbacks {
  onSelection: (s: Selection | null) => void;
  onDragging: (ids: Set<string> | null) => void;
  onTextCreate: (sectionId: string, x: number, y: number) => void;
  /** Every input as it reaches the controller, before any filtering (the Pencil recorder). */
  onInput?: (kind: InputKind, e: InkPointer, sec: SectionHandle) => void;
  /** A pen or highlighter stroke that passed the filters, as it is committed. */
  onCommit?: (sectionId: string, data: StrokeData, id: string) => void;
  /** A pen or highlighter gesture the stray-dot filter threw away (replay reports count them). */
  onDiscard?: (sectionId: string, data: StrokeData) => void;
  /** Strokes the eraser took, as it takes them (replay reports list them). */
  onErase?: (sectionId: string, ids: string[]) => void;
  /** Strokes the store refused (full, unavailable) are kept on screen, not lost: how many are
   *  waiting, after each failure or retry (0: all saved). The host offers retryFailedWrites. */
  onSaveError?: (waiting: number, error?: unknown) => void;
}

export interface ControllerOptions {
  /** False keeps strokes out of the notebook store, undo and the event log (Pencil lab, tests). */
  persist?: boolean;
  /** Wall clock for StrokeData.t0; replay passes the recorded time so output is deterministic. */
  now?: () => number;
  /** StrokeData.device for new strokes (default: this browser's deviceId); replay fixes it. */
  device?: string;
}

const round = (v: number, f: number) => Math.round(v * f) / f;

/** The pointerId of a lasso drawn by a held finger: fed from touch events, it matches no pointer. */
export const FINGER_LASSO = -1;

/** How long a finished remote stroke's copy waits for the saved one to paint. */
const REMOTE_KEPT_MS = 30_000;

export class InkController implements LiveInkView {
  tool: ToolState;
  zoom = 1;
  notebookId: string;
  readonly undo = new UndoStack();
  /** The handwriting layer new and pasted ink goes on (src/lib/layers.ts). Sections hand the eraser
   *  and lasso only this layer's strokes, so the others can't be erased or moved. */
  activeLayerId = DEFAULT_LAYER;

  /** Writes on another layer from now on; a selection on the old one is let go. */
  setActiveLayer(id: string) {
    if (id === this.activeLayerId) return;
    this.activeLayerId = id;
    if (this.selection) this.setSelection(null);
  }
  /** How the lasso picks strokes (Settings → Lasso). */
  private lassoMode: LassoMode = "touch";
  private lassoShape: LassoShape = "free";
  /** What Copy or ⌘C took, kept while the page is open (any notebook). */
  static clipboard: InkClip | null = null;

  setLassoShape(shape: LassoShape) {
    this.lassoShape = shape;
  }

  setLassoMode(mode: LassoMode) {
    this.lassoMode = mode;
  }
  /** The tool's pen parameters, and the part of them new pen strokes store. */
  private pen!: PenParams;
  private penOverrides!: Partial<PenParams>;
  selection: Selection | null = null;

  private live: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private gesture: Gesture | null = null;
  private hover: { sec: SectionHandle; x: number; y: number } | null = null;
  private pending = new Map<string, Pending>();
  private failed = new Map<string, Failed>();
  /** Other devices' strokes still being drawn (src/lib/live-ink.ts), by stroke id. */
  private remote = new Map<string, { sectionId: string; data: StrokeData; path: Path2D; until: number }>();
  private erasedRemote = new Map<string, number>();
  private remoteTick: ReturnType<typeof setTimeout> | null = null;
  private frame = 0;
  // The overlay is a full-window bitmap (22-29 MB); it only has one while something is on it.
  private liveSized = false;
  private liveRelease: ReturnType<typeof setTimeout> | null = null;
  private cb: ControllerCallbacks;
  private persist: boolean;
  private now: () => number;
  private device: string | undefined;
  private unsaved = 0;
  /** Mounted sections, so a finger lasso can find the one under the finger. */
  private sections = new Set<SectionHandle>();

  constructor(notebookId: string, tool: ToolState, cb: ControllerCallbacks, opts: ControllerOptions = {}) {
    this.notebookId = notebookId;
    this.tool = tool;
    this.setPen(tool);
    this.cb = cb;
    this.persist = opts.persist ?? true;
    this.now = opts.now ?? Date.now;
    this.device = opts.device;
  }

  configure(tool: ToolState, zoom: number) {
    if (tool.pen !== this.tool.pen) this.setPen(tool);
    this.tool = tool;
    this.zoom = zoom;
  }

  attachLive(canvas: HTMLCanvasElement | null) {
    if (this.live && this.live !== canvas) {
      this.live.width = 0;
      this.live.height = 0;
    }
    if (this.liveRelease) clearTimeout(this.liveRelease);
    this.liveRelease = null;
    this.liveSized = !renderFlag("lazyOverlay");
    if (!canvas) {
      // The editor is going away mid-stroke: keep what was drawn (sections end it too, but their
      // cleanup runs after this ref is detached and would find the gesture already cleared).
      if (this.gesture) this.end(this.gesture, null);
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.pending.clear();
      this.remote.clear();
      this.setGesture(null);
      this.hover = null;
    }
    this.live = canvas;
    // desynchronized hints a low-latency canvas where supported.
    this.ctx = canvas?.getContext("2d", { desynchronized: true }) ?? null;
    this.resizeLive();
  }

  resizeLive() {
    if (!this.live) return;
    const dpr = window.devicePixelRatio || 1;
    const w = window.innerWidth;
    const h = window.innerHeight;
    // The CSS size must match the backing store exactly. With 100vh, iPad Safari stretches the
    // overlay to the toolbar-collapsed height, so live ink lands below the Pencil tip and then
    // jumps when the tile paints it.
    this.live.style.width = `${w}px`;
    this.live.style.height = `${h}px`;
    if (this.liveSized) {
      this.live.width = Math.round(w * dpr);
      this.live.height = Math.round(h * dpr);
    }
    this.requestFrame();
  }

  /** Gives the overlay its bitmap: first Pencil hover, press or pending stroke after a quiet spell. */
  private wakeLive() {
    if (this.liveRelease) clearTimeout(this.liveRelease);
    this.liveRelease = null;
    if (this.liveSized || !this.live) return;
    this.liveSized = true;
    this.resizeLive();
  }

  /** Frees the overlay's bitmap once nothing has been on it for a while. */
  private releaseLiveLater() {
    if (!this.liveSized || this.liveRelease || !renderFlag("lazyOverlay")) return;
    this.liveRelease = setTimeout(() => {
      this.liveRelease = null;
      if (this.gesture || this.pending.size || this.failed.size || this.remote.size || this.hover || !this.live) return;
      this.liveSized = false;
      this.live.width = 0;
      this.live.height = 0;
    }, 20_000);
  }

  setSelection(s: Selection | null) {
    this.selection = s;
    this.cb.onSelection(s);
  }

  /** Called by tiles after they paint, so the overlay copy of a just-committed stroke can go. */
  /** Other devices' strokes drawn here as live copies, by id (the debug probe). */
  remoteIds(): string[] {
    return [...this.remote.keys()];
  }

  /** Strokes another device erased, so a live copy waiting for one of them goes now instead of
   *  after REMOTE_KEPT_MS. Remembered a while: the copy may be handed over after the erase arrives. */
  dropRemote(ids: Iterable<string>) {
    const now = performance.now();
    for (const [id, at] of this.erasedRemote) if (now - at > REMOTE_KEPT_MS) this.erasedRemote.delete(id);
    let changed = false;
    for (const id of ids) {
      this.erasedRemote.set(id, now);
      changed = this.remote.delete(id) || changed;
    }
    if (changed) this.requestFrame();
  }

  ackPainted(ids: Iterable<string>) {
    let changed = false;
    for (const id of ids) changed = this.pending.delete(id) || this.remote.delete(id) || changed;
    if (changed) this.requestFrame();
  }

  showRemote(id: string, sectionId: string, data: StrokeData) {
    // Erased on its device while its copy was still playing here (live-ink.ts runs a little behind).
    if (this.erasedRemote.has(id)) return;
    this.remote.set(id, { sectionId, data, path: strokePath(data), until: Infinity });
    this.requestFrame();
  }

  hideRemote(id: string, next?: string) {
    const r = this.remote.get(id);
    this.remote.delete(id);
    // Kept: the copy stays, under the saved stroke's id, until that paints, unless it already has.
    const painted = next !== undefined && !!this.sectionById(r?.sectionId ?? "")?.strokes().some((s) => s.id === next);
    if (r && next !== undefined && !painted && !this.erasedRemote.has(next)) this.remote.set(next, { ...r, until: performance.now() + REMOTE_KEPT_MS });
    this.requestFrame();
  }

  isDrawing() {
    return this.gesture !== null;
  }

  private local(e: InkPointer, rect: DOMRect): [number, number] {
    return toLocal(e.clientX, e.clientY, rect, this.zoom);
  }

  private accepts(e: InkPointer) {
    if (e.pointerType === "touch") return false;
    if (e.pointerType === "mouse" && e.button !== 0) return false;
    return true;
  }

  private setPen(tool: ToolState) {
    this.pen = withOverrides(tool.pen);
    this.penOverrides = penOverrides(this.pen);
  }

  private setGesture(g: Gesture | null) {
    this.gesture = g;
    // A stroke being written holds sync back (sync.ts), so its send doesn't compete with the pen.
    // Erasing doesn't: each erased stroke is saved as the eraser passes, and goes at once.
    setInking(g !== null && g.type !== "erase");
  }

  down(e: InkPointer, sec: SectionHandle) {
    this.cb.onInput?.("down", e, sec);
    if (!this.accepts(e)) return;
    // A new pointerdown while a gesture is open means the old pointer's pointerup/pointercancel
    // never reached us (capture lost, Scribble, a system gesture). Finish it and take the new one;
    // ignoring it here is what left the Pencil dead until reload.
    if (this.gesture) this.end(this.gesture, null);
    const rect = sec.el.getBoundingClientRect();
    const [x, y] = this.local(e, rect);
    this.hover = null;
    const kind = this.tool.kind;

    if (kind === "text") {
      this.cb.onTextCreate(sec.id, x, y);
      return;
    }

    e.preventDefault();
    try {
      sec.el.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone (WebKit can deliver a stale pointerdown); still draw.
    }

    const sel = this.selection;
    if (sel && sel.sectionId === sec.id && inBox(sel.box, x, y, 12)) {
      this.startDrag(sec, rect, x, y, e.pointerId);
      return;
    }
    if (sel) this.setSelection(null);

    if (kind === "eraser") {
      const g: Gesture = { type: "erase", sec, rect, last: [x, y], at: [x, y], erased: new Set(), pointerId: e.pointerId };
      this.setGesture(g);
      this.eraseAlong(g, x, y);
    } else if (kind === "lasso") {
      this.setGesture({ type: "lasso", sec, rect, poly: [[x, y]], pointerId: e.pointerId });
    } else {
      const hl = kind === "highlighter";
      const data: StrokeData = {
        tool: hl ? "highlighter" : "pen",
        color: hl ? this.tool.hlColor : this.tool.penColor,
        size: hl ? this.tool.hlSize : this.tool.penSize,
        pts: [],
        t0: this.now(),
        input: e.pointerType,
        device: this.device ?? deviceId(),
        ...(hl || !Object.keys(this.penOverrides).length ? {} : { pen: this.penOverrides }),
        // On the layer being written (FT-037); the first layer's ink stays untagged.
        ...(this.activeLayerId !== DEFAULT_LAYER ? { layerId: this.activeLayerId } : {}),
      };
      const id = nanoid();
      const g: Extract<Gesture, { type: "ink" }> = { type: "ink", id, sec, rect, data, predicted: [], t0: e.timeStamp, contact: { durationMs: 0, maxPressure: 0 }, pointerId: e.pointerId };
      // Only stored strokes go live: the Pencil lab and replay keep theirs to themselves.
      if (this.persist) g.live = new LiveInkSender(id, this.notebookId, sec.id, data);
      this.setGesture(g);
      this.addPoints(g, [e]);
    }
    this.requestFrame();
  }

  move(e: InkPointer, sec: SectionHandle) {
    this.cb.onInput?.("move", e, sec);
    let g = this.gesture;
    // The pointer is hovering with nothing pressed: its pointerup was lost. End the gesture.
    if (g && e.pointerId === g.pointerId && e.buttons === 0) {
      this.end(g, null);
      g = null;
    }
    if (!g) {
      if (e.pointerType === "pen" && e.buttons === 0) {
        const rect = sec.el.getBoundingClientRect();
        const [x, y] = this.local(e, rect);
        this.hover = { sec, x, y };
        this.requestFrame();
      }
      return;
    }
    if (e.pointerId !== g.pointerId) return;
    const events = e.getCoalescedEvents?.() ?? [e];
    const evs = events.length ? events : [e];

    if (g.type === "ink") {
      this.addPoints(g, evs);
      // Only the nearest predictions are used: far ones overshoot on direction changes and at the
      // stroke end, where the line then visibly retracts when the prediction is dropped.
      const predicted = (e.getPredictedEvents?.() ?? []).slice(0, this.pen.maxPredicted);
      const pts = g.data.pts;
      // Predictions carry the last real pressure and time, so they can't change the line's width.
      const lastP = pts[pts.length - 4];
      const lastT = pts[pts.length - 1];
      g.predicted = [];
      for (const p of predicted) {
        const [x, y] = this.local(p, g.rect);
        g.predicted.push(round(x, 100), round(y, 100), lastP, 0, 0, lastT);
      }
    } else if (g.type === "erase") {
      for (const ev of evs) {
        const [x, y] = this.local(ev, g.rect);
        this.eraseAlong(g, x, y);
      }
    } else if (g.type === "lasso") {
      for (const ev of evs) g.poly.push(this.local(ev, g.rect));
    } else if (g.type === "drag") {
      const [x, y] = this.local(e, g.rect);
      [g.dx, g.dy] = this.selection ? clampMove(this.selection.box, x - g.start[0], y - g.start[1], g.rect.height / this.zoom) : [x - g.start[0], y - g.start[1]];
    } else if (g.type === "resize") {
      const [x, y] = this.local(e, g.rect);
      // Corners keep the proportions, sides stretch; Shift swaps that, Option grows about the centre.
      g.to = resizeBox(g.from, g.handle, x - g.start[0], y - g.start[1], {
        keepRatio: isCorner(g.handle) !== !!e.shiftKey,
        fromCentre: !!e.altKey,
        min: MIN_RESIZE,
        within: { minX: 0, minY: 0, maxX: PAGE_WIDTH, maxY: g.rect.height / this.zoom },
      });
    }
    this.requestFrame();
  }

  /**
   * Starts moving the selection from a press on its box. Unlike drawing, any pointer may do this,
   * a finger included, so on the iPad the selection can be dragged by hand.
   */
  grab(e: InkPointer, sec: SectionHandle, target: Pick<Element, "setPointerCapture">) {
    this.cb.onInput?.("grab", e, sec);
    const sel = this.selection;
    if (!sel || sel.sectionId !== sec.id) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (this.gesture) this.end(this.gesture, null);
    e.preventDefault();
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone; the drag still follows any moves that arrive.
    }
    const rect = sec.el.getBoundingClientRect();
    const [x, y] = this.local(e, rect);
    this.hover = null;
    this.startDrag(sec, rect, x, y, e.pointerId);
  }

  /**
   * Starts resizing the selection from a press on one of its handles (SectionView). Like grab(),
   * any pointer may do it; the corner or side pressed decides which edges move.
   */
  grabHandle(e: InkPointer, sec: SectionHandle, target: Pick<Element, "setPointerCapture">, handle: Handle) {
    this.cb.onInput?.("grab", e, sec);
    const sel = this.selection;
    if (!sel || sel.sectionId !== sec.id || !sel.ids.size) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (this.gesture) this.end(this.gesture, null);
    e.preventDefault();
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone; the resize still follows any moves that arrive.
    }
    const rect = sec.el.getBoundingClientRect();
    const [x, y] = this.local(e, rect);
    this.hover = null;
    const strokes = sec.strokes().filter((s) => sel.ids.has(s.id));
    const images = (sec.images?.() ?? []).filter((s) => sel.ids.has(s.id));
    this.setGesture({ type: "resize", sec, rect, handle, start: [x, y], from: sel.box, to: sel.box, strokes, images, pointerId: e.pointerId });
    this.cb.onDragging(sel.ids);
    this.requestFrame();
  }

  private startDrag(sec: SectionHandle, rect: DOMRect, x: number, y: number, pointerId: number) {
    const sel = this.selection!;
    const strokes = sec.strokes().filter((s) => sel.ids.has(s.id));
    const images = (sec.images?.() ?? []).filter((s) => sel.ids.has(s.id));
    this.setGesture({ type: "drag", sec, rect, start: [x, y], dx: 0, dy: 0, strokes, images, pointerId });
    this.cb.onDragging(sel.ids);
    this.requestFrame();
  }

  up(e: InkPointer, sec?: SectionHandle) {
    if (sec) this.cb.onInput?.("up", e, sec);
    const g = this.gesture;
    if (!g || e.pointerId !== g.pointerId) return;
    this.end(g, e.type === "pointercancel" ? null : e);
  }

  /** Capture was taken away mid-gesture (element detached, system gesture): the up may never come. */
  lostCapture(e: InkPointer, sec: SectionHandle) {
    this.cb.onInput?.("lost", e, sec);
    const g = this.gesture;
    // Only the gesture's own section: a stale gesture's section losing capture to a new stroke with
    // the same pointerId must not end that new stroke.
    if (g && e.pointerId === g.pointerId && sec.id === g.sec.id) this.end(g, null);
  }

  /** Adds a mounted section; returns the call that removes it. */
  registerSection(sec: SectionHandle) {
    this.sections.add(sec);
    return () => void this.sections.delete(sec);
  }

  /** A mounted section by id (the lasso circle's Duplicate needs the selection's section). */
  sectionById(id: string) {
    for (const sec of this.sections) if (sec.id === id) return sec;
    return null;
  }

  private sectionAt(clientX: number, clientY: number) {
    for (const sec of this.sections) {
      const el = sec.el as HTMLElement | null;
      const r = el?.getBoundingClientRect();
      if (r && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return sec;
    }
    return null;
  }

  /**
   * Starts a lasso from a finger press and hold, whatever the tool. Fingers never reach down()
   * (they scroll), so the editor feeds it from touch events: extendFingerLasso as the finger moves,
   * endFingerLasso when it lifts. False when there is no page under the finger or the Pencil is busy.
   */
  beginFingerLasso(clientX: number, clientY: number) {
    if (this.gesture) return false;
    const sec = this.sectionAt(clientX, clientY);
    if (!sec) return false;
    const rect = sec.el.getBoundingClientRect();
    this.hover = null;
    if (this.selection) this.setSelection(null);
    this.setGesture({ type: "lasso", sec, rect, poly: [toLocal(clientX, clientY, rect, this.zoom)], pointerId: FINGER_LASSO });
    this.requestFrame();
    return true;
  }

  extendFingerLasso(clientX: number, clientY: number) {
    const g = this.gesture;
    if (g?.type !== "lasso" || g.pointerId !== FINGER_LASSO) return;
    g.poly.push(toLocal(clientX, clientY, g.rect, this.zoom));
    this.requestFrame();
  }

  /** Lifting selects what the lasso circled; `cancel` (a second finger, say) drops it instead. */
  endFingerLasso(cancel = false) {
    const g = this.gesture;
    if (g?.type !== "lasso" || g.pointerId !== FINGER_LASSO) return;
    if (!cancel) return this.end(g, null);
    this.setGesture(null);
    this.requestFrame();
  }

  /** Ends the open gesture, keeping what was drawn: page hidden, window blurred, section unmounted. */
  endGesture(sectionId?: string) {
    const g = this.gesture;
    if (g && (!sectionId || g.sec.id === sectionId)) this.end(g, null);
  }

  private end(g: Gesture, last: InkPointer | null) {
    if (this.gesture === g) this.setGesture(null);
    if (last && g.type === "ink") this.addPoints(g, [last]);

    if (g.type === "ink") void this.commitInk(g);
    else if (g.type === "erase") this.commitErase(g);
    else if (g.type === "lasso") this.commitLasso(g);
    else if (g.type === "drag") void this.commitDrag(g);
    else if (g.type === "resize") void this.commitResize(g);
    this.requestFrame();
  }

  leave() {
    if (this.hover) {
      this.hover = null;
      this.requestFrame();
    }
  }

  async deleteSelection() {
    const sel = this.selection;
    if (!sel) return;
    const ids = [...sel.ids];
    this.setSelection(null);
    await setDeleted(ids, true);
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({ label: "delete", undo: () => setDeleted(ids, false), redo: () => setDeleted(ids, true) });
    void logEvent(this.notebookId, sel.sectionId, "lasso_delete", { ids });
  }

  /**
   * Copies the selected strokes a little down and to the right (kept on the page) and selects the
   * copy, so it can be dragged straight into place: rewriting a line of working, a repeated diagram.
   */
  async duplicateSelection(sec: SectionHandle) {
    const sel = this.selection;
    if (!sel || sel.sectionId !== sec.id || !this.persist) return;
    const originals = sec.strokes().filter((s) => sel.ids.has(s.id));
    const pictures = (sec.images?.() ?? []).filter((s) => sel.ids.has(s.id));
    if (!originals.length && !pictures.length) return;
    const height = sec.el.getBoundingClientRect().height / this.zoom;
    const [dx, dy] = clampMove(sel.box, DUPLICATE_OFFSET, DUPLICATE_OFFSET, height);
    // Strokes paint in t0 order, so the copies take times just up to now, in their originals'
    // order: kept as they were, they would paint under everything drawn since.
    const now = this.now();
    const copies = originals
      .sort((a, b) => a.data.t0 - b.data.t0)
      .map((s, i, all) => newEntity<"stroke", StrokeData>("stroke", this.notebookId, sec.id, { ...s.data, t0: now - (all.length - 1 - i), pts: shiftPts(s.data.pts, dx, dy) }));
    const pictureCopies = pictures.map((s) => newEntity<"image", ImageData>("image", this.notebookId, sec.id, { ...s.data, x: s.data.x + dx, y: s.data.y + dy }));
    await putEntities([...pictureCopies, ...copies].map((r) => stored(sec, r)));
    const ids = [...copies, ...pictureCopies].map((s) => s.id);
    const copySel = { sectionId: sec.id, ids: new Set(ids), box: shift(sel.box, dx, dy), area: sel.area && shift(sel.area, dx, dy), bounds: sel.bounds && shift(sel.bounds, dx, dy) };
    this.setSelection(copySel);
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({
      label: "duplicate",
      undo: async () => {
        // The copy's box would be left framing nothing.
        if (this.selection?.ids === copySel.ids) this.setSelection(null);
        await setDeleted(ids, true);
      },
      redo: () => setDeleted(ids, false),
    });
    void logEvent(this.notebookId, sec.id, "lasso_duplicate", { from: [...sel.ids], ids, dx, dy });
  }

  /** Copies the selected strokes and pictures (Copy, ⌘C); false when nothing is selected. */
  copySelection() {
    const sel = this.selection;
    const sec = sel && this.sectionById(sel.sectionId);
    if (!sel || !sec) return false;
    const strokes = sec.strokes().filter((s) => sel.ids.has(s.id)).sort((a, b) => a.data.t0 - b.data.t0).map((s) => s.data);
    const images = (sec.images?.() ?? []).filter((s) => sel.ids.has(s.id)).map((s) => s.data);
    if (!strokes.length && !images.length) return false;
    InkController.clipboard = { strokes, images, box: sel.box };
    return true;
  }

  /** Pastes what was copied centred on (x, y), kept on the page's width, selected so it can be
   *  moved straight away. One undoable step. */
  async pasteClip(sec: SectionHandle, x: number, y: number) {
    const clip = InkController.clipboard;
    if (!clip || !this.persist) return;
    const w = clip.box.maxX - clip.box.minX, h = clip.box.maxY - clip.box.minY;
    const dx = Math.min(Math.max(x, w / 2), Math.max(w / 2, PAGE_WIDTH - w / 2)) - (clip.box.minX + w / 2);
    const dy = Math.max(y, h / 2) - (clip.box.minY + h / 2);
    const now = this.now();
    const strokes = clip.strokes.map((d, i, all) => newEntity<"stroke", StrokeData>("stroke", this.notebookId, sec.id, onLayer({ ...d, t0: now - (all.length - 1 - i), pts: shiftPts(d.pts, dx, dy) }, this.activeLayerId)));
    const images = clip.images.map((d) => newEntity<"image", ImageData>("image", this.notebookId, sec.id, { ...d, x: d.x + dx, y: d.y + dy }));
    await putEntities([...images, ...strokes].map((r) => stored(sec, r)));
    const ids = [...strokes, ...images].map((s) => s.id);
    const pasted = { sectionId: sec.id, ids: new Set(ids), box: shift(clip.box, dx, dy) };
    this.setSelection(pasted);
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({
      label: "paste",
      undo: async () => {
        if (this.selection?.ids === pasted.ids) this.setSelection(null);
        await setDeleted(ids, true);
      },
      redo: () => setDeleted(ids, false),
    });
    void logEvent(this.notebookId, sec.id, "lasso_paste", { ids, dx, dy });
  }

  /**
   * The selected picture the crop frame opens on, and where its frame starts: the whole picture,
   * whatever the lasso drew around it, so the crop is set by dragging the frame alone.
   */
  cropCandidate(): { sectionId: string; row: ImageEntity; keep: Box } | null {
    const sel = this.selection;
    if (!sel) return null;
    const row = (this.sectionById(sel.sectionId)?.images?.() ?? []).find((r) => sel.ids.has(r.id));
    return row ? { sectionId: sel.sectionId, row, keep: imageBox(row.data) } : null;
  }

  /**
   * Cuts one picture down to `keep` (page units, inside the picture), as one undoable step: what
   * the crop frame (CropFrame.tsx) sets by dragging.
   */
  cropImageTo(sectionId: string, id: string, keep: Box) {
    const row = (this.sectionById(sectionId)?.images?.() ?? []).find((r) => r.id === id);
    if (!row) return Promise.resolve(0);
    const f = imageBox(row.data);
    const k = { minX: Math.max(f.minX, keep.minX), minY: Math.max(f.minY, keep.minY), maxX: Math.min(f.maxX, keep.maxX), maxY: Math.min(f.maxY, keep.maxY) };
    const whole = (["minX", "minY", "maxX", "maxY"] as const).every((e) => Math.abs(k[e] - f[e]) < 0.5);
    return whole || k.maxX - k.minX < 1 || k.maxY - k.minY < 1 ? Promise.resolve(0) : this.cropImages([{ row, keep: k }]);
  }

  private async cropImages(parts: { row: ImageEntity; keep: Box }[]) {
    if (!this.persist || !parts.length) return 0;
    const cuts = await Promise.all(
      parts.map(async ({ row, keep }) => {
        const src = await cropImage(row.data, keep);
        return src ? { row, data: { ...row.data, src, x: Math.round(keep.minX), y: Math.round(keep.minY), w: Math.round(keep.maxX - keep.minX), h: Math.round(keep.maxY - keep.minY) } } : null;
      }),
    );
    const done = cuts.filter((c): c is NonNullable<typeof c> => !!c);
    if (!done.length) return 0;
    const sec = this.sectionById(done[0].row.parentId);
    const before = done.map((c) => stored(sec, c.row)), after = done.map((c) => stored(sec, { ...c.row, data: c.data }));
    const write = async (to: ImageEntity[]) => {
      const rows = (await db.entities.bulkGet(to.map((c) => c.id))) as (ImageEntity | undefined)[];
      await putEntities(to.flatMap((c, i) => (rows[i] ? [{ ...rows[i]!, parentId: c.parentId, data: c.data }] : [])));
      await this.refreshSelectionBox();
    };
    await write(after);
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({ label: "crop", undo: () => write(before), redo: () => write(after) });
    void logEvent(this.notebookId, done[0].row.parentId, "image_crop", { ids: done.map((c) => c.row.id) });
    return done.length;
  }

  /**
   * Puts a picture (an encoded clipboard image) on the page centred on (x, y), selected so it can
   * be moved or resized straight away. One undoable step.
   */
  async pasteImage(sec: SectionHandle, x: number, y: number, picture: { src: string; width: number; height: number }) {
    if (!this.persist) return;
    const row = newEntity<"image", ImageData>("image", this.notebookId, sec.id, { ...placeImage(picture.width, picture.height, x, y), src: picture.src });
    await putEntities([stored(sec, row)]);
    const pasted = { sectionId: sec.id, ids: new Set([row.id]), box: imageBox(row.data) };
    this.setSelection(pasted);
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({
      label: "paste",
      undo: async () => {
        if (this.selection?.ids === pasted.ids) this.setSelection(null);
        await setDeleted([row.id], true);
      },
      redo: () => setDeleted([row.id], false),
    });
    void logEvent(this.notebookId, sec.id, "image_paste", { id: row.id, w: row.data.w, h: row.data.h });
  }

  /** Gives the selected strokes one colour, as one undoable step. */
  recolorSelection(color: string) {
    return this.restyleSelection("recolour", () => ({ color }));
  }

  /**
   * Scales the selection by `k` about its centre, line widths too, as one undoable step. A box
   * that would cross the page's left, right or top edge is moved back onto the page.
   */
  scaleSelection(factor: number) {
    const sel = this.selection;
    if (!sel) return;
    // Never wider than the page: past that the ink would be clipped wherever it was moved.
    const width = sel.box.maxX - sel.box.minX;
    const k = factor > 1 && width > 0 ? Math.max(1, Math.min(factor, PAGE_WIDTH / width)) : factor;
    if (k === 1) return;
    const cx = (sel.box.minX + sel.box.maxX) / 2;
    const cy = (sel.box.minY + sel.box.maxY) / 2;
    const scaled = { minX: cx + (sel.box.minX - cx) * k, maxX: cx + (sel.box.maxX - cx) * k, minY: cy + (sel.box.minY - cy) * k, maxY: cy + (sel.box.maxY - cy) * k };
    const dx = scaled.minX < 0 ? -scaled.minX : scaled.maxX > PAGE_WIDTH ? Math.max(-scaled.minX, PAGE_WIDTH - scaled.maxX) : 0;
    const dy = scaled.minY < 0 ? -scaled.minY : 0;
    return this.transformSelection(sel.box, shift(scaled, dx, dy), k > 1 ? "enlarge" : "shrink");
  }

  /**
   * Stretches the selection from the box `from` onto `to`, as one undoable step. Line widths
   * scale by the mean of the two stretches, so a squashed stroke keeps a sensible weight.
   */
  transformSelection(from: Box, to: Box, label = "resize") {
    const sel = this.selection;
    if (!sel) return;
    const m = boxMap(from, to);
    const k = Math.sqrt(m.kx * m.ky);
    // The drawn rectangle grows and shrinks with what it holds.
    if (sel.area || sel.bounds) this.setSelection({ ...sel, area: sel.area && mapBox(sel.area, m), bounds: sel.bounds && mapBox(sel.bounds, m) });
    return this.restyleSelection(
      label,
      (d) => {
        const pts = d.pts.slice();
        for (let i = 0; i < pts.length; i += STROKE_STRIDE) {
          pts[i] = pts[i] * m.kx + m.ox;
          pts[i + 1] = pts[i + 1] * m.ky + m.oy;
        }
        // A stroke from the iPad keeps its PencilKit copy for a move, but a stretch changes its
        // shape and width: the copy would show the old one there, so it goes (undo brings it back).
        return { pts, size: d.size * k, ...(d.pk !== undefined || d.pkAt !== undefined ? { pk: undefined, pkAt: undefined, pkScale: undefined } : {}) };
      },
      (d) => ({ x: d.x * m.kx + m.ox, y: d.y * m.ky + m.oy, w: d.w * m.kx, h: d.h * m.ky }),
    );
  }

  /**
   * Changes some fields of the selected strokes (`patchOf` returns just those) as one undoable
   * step. Undo and redo touch only those fields, and only on strokes that still hold what the step
   * left: an edit made since (a move synced from the Mac, say) is kept, not rolled back.
   */
  private async restyleSelection(label: string, patchOf: (d: StrokeData) => Partial<StrokeData>, imagePatchOf?: (d: ImageData) => Partial<ImageData>) {
    const sel = this.selection;
    if (!sel || !this.persist) return;
    // Pictures change only with their own patch (a recolour leaves them be).
    const rows = (await db.entities.bulkGet([...sel.ids])).filter(
      (r): r is StrokeEntity | ImageEntity => !!r && !r.deleted && (r.kind === "stroke" || (r.kind === "image" && !!imagePatchOf)),
    );
    if (!rows.length) return;
    type Fields = Record<string, unknown>;
    // What each step leaves of a row, where it's kept: a patch is of the row as it shows.
    type Step = Map<string, { parentId: string; data: Fields }>;
    const sec = this.sectionById(sel.sectionId);
    const after: Step = new Map(), before: Step = new Map();
    for (const r of rows) {
      const at = shown(sec, r);
      if (!at) continue;
      const patch: Fields = at.kind === "image" ? imagePatchOf!(at.data) : patchOf(at.data);
      const next = stored(sec, { ...at, data: { ...at.data, ...patch } } as typeof at);
      after.set(r.id, { parentId: next.parentId, data: pick(next.data as unknown as Fields, Object.keys(patch)) });
      before.set(r.id, { parentId: r.parentId, data: pick(r.data as unknown as Fields, Object.keys(patch)) });
    }
    const apply = async (from: Step, to: Step) => {
      const now = (await db.entities.bulkGet([...to.keys()])).filter((r) => !!r && holds(r.data as Fields, from.get(r.id)!.data));
      if (now.length) await putEntities(now.map((r) => ({ ...r!, parentId: to.get(r!.id)!.parentId, data: { ...(r!.data as Fields), ...to.get(r!.id)!.data } })));
      await this.refreshSelectionBox();
    };
    await apply(before, after);
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({ label, undo: () => apply(after, before), redo: () => apply(before, after) });
    void logEvent(this.notebookId, sel.sectionId, `lasso_${label}`, { ids: [...sel.ids] });
  }

  /** Fits the selection box to its strokes and pictures as stored now, after an edit, undo or redo moved them. */
  private async refreshSelectionBox() {
    const sel = this.selection;
    if (!sel) return;
    const sec = this.sectionById(sel.sectionId);
    const rows = (await db.entities.bulkGet([...sel.ids]))
      .filter((r): r is StrokeEntity | ImageEntity => !!r && !r.deleted && (r.kind === "stroke" || r.kind === "image"))
      .flatMap((r) => shown(sec, r) ?? []);
    const box = unionBox([...rows.map((r) => (r.kind === "image" ? imageBox(r.data) : dataBox(r.data))), ...(sel.area ? [sel.area] : [])]);
    // Only if it is still the same selection once the rows have been read.
    if (box && this.selection === sel) this.setSelection({ ...sel, box });
  }

  private addPoints(g: Extract<Gesture, { type: "ink" }>, evs: InkPointer[]) {
    const pts = g.data.pts;
    for (const ev of evs) {
      // Tracked for every event, stored or not: a held dot has duplicate points but real duration.
      g.contact.durationMs = Math.max(g.contact.durationMs, ev.timeStamp - g.t0);
      if (ev.pointerType === "pen") g.contact.maxPressure = Math.max(g.contact.maxPressure, ev.pressure);
      const [x, y] = this.local(ev, g.rect);
      appendPoint(pts, x, y, ev, g.t0, this.pen.dropOutOfOrder);
    }
    g.live?.update();
  }

  private async commitInk(g: Extract<Gesture, { type: "ink" }>) {
    if (!g.data.pts.length) return g.live?.end(false);
    // Pencil bounce, a resting tip or a cancelled Scribble touch: not ink.
    if (isStrayDot(g.data, g.contact, this.pen)) {
      g.live?.end(false);
      this.cb.onDiscard?.(g.sec.id, g.data);
      return;
    }
    g.live?.end(true);
    if (!this.persist) {
      // Not stored: the host paints it (and acks the id) or only inspects it.
      const id = `unsaved-${++this.unsaved}`;
      this.cb.onCommit?.(g.sec.id, g.data, id);
      // With no overlay (headless replay) there is nothing to paint, and no Path2D to build.
      if (this.live) this.pending.set(id, { data: g.data, path: strokePath(g.data), sec: g.sec, until: performance.now() + 1500 });
      return;
    }
    const stroke = stored(g.sec, newEntity<"stroke", StrokeData>("stroke", this.notebookId, g.sec.id, g.data, g.id));
    this.cb.onCommit?.(g.sec.id, g.data, stroke.id);
    const path = strokePath(g.data);
    this.pending.set(stroke.id, { data: g.data, path, sec: g.sec, until: performance.now() + 1500 });
    let saved: StrokeEntity;
    try {
      [saved] = await putEntities([stroke]);
    } catch (error) {
      // The store refused it (full, unavailable): keep it drawn and waiting, under its own id, so a
      // retry can't make a second copy, and say so.
      this.pending.delete(stroke.id);
      this.failed.set(stroke.id, { entity: stroke, path, sec: g.sec });
      this.requestFrame();
      this.cb.onSaveError?.(this.failed.size, error);
      return;
    }
    this.saved(saved, path, g.sec);
    g.sec.afterPen?.(g.data);
    // The store works again: strokes it refused earlier go now too.
    if (this.failed.size) void this.retryFailedWrites();
  }

  /** What a stroke's save brings: its outline cached, activity, an undo step and the log. */
  private saved(saved: StrokeEntity, path: Path2D, sec: SectionHandle) {
    seedPath(shown(sec, saved) ?? saved, path);
    const id = saved.id;
    const data = saved.data;
    // The layout re-renders the whole editor on activity; let the next stroke start first.
    const at = Date.now();
    whenIdle(() => emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at }));
    this.undo.push({ label: "stroke", undo: () => setDeleted([id], true), redo: () => setDeleted([id], false) });
    const n = data.pts.length / STROKE_STRIDE;
    const box = dataBox(data);
    whenIdle(() => void logEvent(this.notebookId, sec.id, "stroke", { id, tool: data.tool, points: n, durationMs: data.pts[data.pts.length - 1], box }));
  }

  /** Strokes the store refused, waiting to be saved. */
  get unsavedStrokes() {
    return this.failed.size;
  }

  /** Saves the refused strokes again, in the order drawn and under their own ids. True once all are stored. */
  async retryFailedWrites(): Promise<boolean> {
    const waiting = [...this.failed.values()];
    if (!waiting.length) return true;
    let saved: StrokeEntity[];
    try {
      saved = await putEntities(waiting.map((f) => f.entity));
    } catch (error) {
      this.cb.onSaveError?.(this.failed.size, error);
      return false;
    }
    saved.forEach((s, i) => {
      this.failed.delete(s.id);
      this.saved(s, waiting[i].path, waiting[i].sec);
    });
    this.requestFrame();
    this.cb.onSaveError?.(this.failed.size);
    return this.failed.size === 0;
  }

  private eraseAlong(g: Extract<Gesture, { type: "erase" }>, x: number, y: number) {
    const candidates = g.sec.strokes().filter((s) => !g.erased.has(s.id));
    const hits = hitStrokes(candidates, g.last[0], g.last[1], x, y, this.tool.eraserSize / 2);
    g.last = [x, y];
    g.at = [x, y];
    if (!hits.length) return;
    const ids = hits.map((h) => h.id);
    ids.forEach((id) => g.erased.add(id));
    this.cb.onErase?.(g.sec.id, ids);
    if (this.persist) void setDeleted(ids, true);
  }

  private commitErase(g: Extract<Gesture, { type: "erase" }>) {
    if (!g.erased.size || !this.persist) return;
    const ids = [...g.erased];
    const at = Date.now();
    whenIdle(() => emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at }));
    this.undo.push({ label: "erase", undo: () => setDeleted(ids, false), redo: () => setDeleted(ids, true) });
    whenIdle(() => void logEvent(this.notebookId, g.sec.id, "erase", { ids }));
  }

  private commitLasso(g: Extract<Gesture, { type: "lasso" }>) {
    const rect = this.lassoShape === "rect";
    const poly = rect ? rectPoly(g.poly) : g.poly;
    // What was drawn, kept on the page: the area Copy image takes and Crop keeps.
    const drawn = clipBox(unionBox(poly.map(([x, y]) => ({ minX: x, maxX: x, minY: y, maxY: y })))!, g.rect.height / this.zoom);
    const picked = lassoStrokes(g.sec.strokes(), poly, this.lassoMode);
    const pictures = lassoImages(g.sec.images?.() ?? [], poly, this.lassoMode);
    const area = rect && drawn && drawn.maxX - drawn.minX >= 8 && drawn.maxY - drawn.minY >= 8 ? drawn : undefined;
    if (!picked.length && !pictures.length && !area) return;
    const box = unionBox([...picked.map(strokeBox), ...pictures.map((p) => imageBox(p.data)), ...(area ? [area] : [])])!;
    this.setSelection({ sectionId: g.sec.id, ids: new Set([...picked, ...pictures].map((s) => s.id)), box, area, bounds: drawn ?? undefined });
  }

  private async commitDrag(g: Extract<Gesture, { type: "drag" }>) {
    const { dx, dy, strokes, images } = g;
    const sel = this.selection;
    if ((Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) || !this.persist) {
      this.cb.onDragging(null);
      return;
    }
    const rows = [...strokes, ...images], ids = rows.map((s) => s.id);
    const from = rows.map((r) => stored(g.sec, r)), to = rows.map((r) => stored(g.sec, shiftRow(r, dx, dy)));
    await putEntities(to);
    this.cb.onDragging(null);
    if (sel) this.setSelection({ ...sel, box: shift(sel.box, dx, dy), area: sel.area && shift(sel.area, dx, dy), bounds: sel.bounds && shift(sel.bounds, dx, dy) });
    // The selection box follows the ink back and forth, if those strokes are still selected.
    const step = async (a: typeof rows, b: typeof rows) => {
      const now = (await db.entities.bulkGet(ids)) as (typeof rows[number] | undefined)[];
      await putEntities(now.flatMap((r, i) => {
        if (!r) return [];
        const [x0, y0] = startOf(a[i]), [x1, y1] = startOf(b[i]);
        return { ...shiftRow(r, x1 - x0, y1 - y0), parentId: b[i].parentId };
      }));
      await this.refreshSelectionBox();
    };
    emitActivity({ notebookId: this.notebookId, source: "local", kinds: ["stroke"], at: Date.now() });
    this.undo.push({ label: "move", undo: () => step(to, from), redo: () => step(from, to) });
    whenIdle(() => void logEvent(this.notebookId, g.sec.id, "lasso_move", { ids, dx, dy }));
  }

  private async commitResize(g: Extract<Gesture, { type: "resize" }>) {
    const same = (["minX", "minY", "maxX", "maxY"] as const).every((k) => Math.abs(g.to[k] - g.from[k]) < 0.5);
    if (!same && this.persist && this.selection) await this.transformSelection(g.from, g.to);
    this.cb.onDragging(null);
    if (!same) whenIdle(() => void logEvent(this.notebookId, g.sec.id, "lasso_resize", { handle: g.handle, from: g.from, to: g.to }));
  }

  requestFrame() {
    // No overlay attached (headless replay, tests): draw() would have nothing to draw on.
    if (this.frame || !this.live) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private draw() {
    const ctx = this.ctx;
    const canvas = this.live;
    if (!ctx || !canvas) return;
    if (this.gesture || this.pending.size || this.failed.size || this.remote.size || this.hover) this.wakeLive();
    else this.releaseLiveLater();
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // Section rects are in client coordinates; the overlay is not always at (0, 0) on iOS (e.g.
    // while the keyboard shifts the visual viewport).
    const origin = this.gesture || this.pending.size || this.failed.size || this.remote.size || this.hover ? canvas.getBoundingClientRect() : null;

    const toSection = (rect: DOMRect) => {
      ctx.setTransform(dpr * this.zoom, 0, 0, dpr * this.zoom, dpr * (rect.left - origin!.left), dpr * (rect.top - origin!.top));
    };

    const now = performance.now();
    for (const [id, p] of this.pending) {
      if (now > p.until) {
        this.pending.delete(id);
        continue;
      }
      // A section that unmounted (deleted, editor closing) has no element; its tile never acks.
      const el = p.sec.el as HTMLElement | null;
      if (!el) {
        this.pending.delete(id);
        continue;
      }
      toSection(el.getBoundingClientRect());
      paintStroke(ctx, p.data, p.path);
    }
    if (this.pending.size) this.requestFrame();
    // Unsaved strokes stay drawn, with no time limit, until a retry stores them.
    for (const f of this.failed.values()) {
      const el = f.sec.el as HTMLElement | null;
      if (!el) continue;
      toSection(el.getBoundingClientRect());
      paintStroke(ctx, f.entity.data, f.path);
    }

    for (const [id, r] of this.remote) {
      const el = this.sectionById(r.sectionId)?.el as HTMLElement | null | undefined;
      if (now > r.until) {
        this.remote.delete(id);
        continue;
      }
      // Not on screen here (another section, scrolled away): drawn once it mounts.
      if (!el) continue;
      toSection(el.getBoundingClientRect());
      paintStroke(ctx, r.data, r.path);
    }
    // A kept copy must disappear at its deadline even when nothing else redraws.
    if (!this.remoteTick && [...this.remote.values()].some((r) => r.until !== Infinity)) {
      this.remoteTick = setTimeout(() => { this.remoteTick = null; this.requestFrame(); }, 1000);
    }

    const g = this.gesture;
    if (g?.type === "ink" && g.data.pts.length) {
      toSection(g.rect);
      const data = g.predicted.length ? { ...g.data, pts: g.data.pts.concat(g.predicted) } : g.data;
      // Drawn exactly as it will be committed (last: true puts the end on the tip rather than
      // trailing behind it), so lifting the Pencil doesn't visibly change the stroke.
      paintStroke(ctx, data, strokePath(data));
    } else if (g?.type === "erase") {
      toSection(g.rect);
      ctx.beginPath();
      ctx.arc(g.at[0], g.at[1], this.tool.eraserSize / 2, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(100,116,139,0.8)";
      ctx.lineWidth = 1.5 / this.zoom;
      ctx.stroke();
    } else if (g?.type === "lasso") {
      toSection(g.rect);
      ctx.beginPath();
      const poly = this.lassoShape === "rect" ? rectPoly(g.poly) : g.poly;
      poly.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (this.lassoShape === "rect") ctx.closePath();
      ctx.setLineDash([6 / this.zoom, 5 / this.zoom]);
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 1.5 / this.zoom;
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (g?.type === "drag") {
      toSection(g.rect);
      ctx.translate(g.dx, g.dy);
      for (const p of g.images) {
        const img = imageElement(p.data.src);
        if (img.complete) ctx.drawImage(img, p.data.x, p.data.y, p.data.w, p.data.h);
      }
      for (const s of g.strokes) paintStroke(ctx, s.data, cachedPath(s));
    } else if (g?.type === "resize") {
      toSection(g.rect);
      const m = boxMap(g.from, g.to);
      ctx.save();
      ctx.transform(m.kx, 0, 0, m.ky, m.ox, m.oy);
      for (const p of g.images) {
        const img = imageElement(p.data.src);
        if (img.complete) ctx.drawImage(img, p.data.x, p.data.y, p.data.w, p.data.h);
      }
      for (const s of g.strokes) paintStroke(ctx, s.data, cachedPath(s));
      ctx.restore();
      // The box as it will be, and its size, as Figma shows them.
      const { minX, minY, maxX, maxY } = g.to;
      ctx.strokeStyle = "#3b82f6";
      ctx.lineWidth = 1.5 / this.zoom;
      ctx.strokeRect(minX, minY, maxX - minX, maxY - minY);
      const label = `${Math.round(maxX - minX)} × ${Math.round(maxY - minY)}`;
      const f = 11 / this.zoom;
      ctx.font = `600 ${f}px ui-sans-serif, system-ui, sans-serif`;
      const tw = ctx.measureText(label).width + f;
      const lx = (minX + maxX) / 2 - tw / 2, ly = maxY + f * 0.8;
      ctx.fillStyle = "#3b82f6";
      ctx.beginPath();
      ctx.roundRect(lx, ly, tw, f * 1.8, f * 0.4);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.textBaseline = "middle";
      ctx.fillText(label, lx + f / 2, ly + f * 0.9);
    }

    const hoverEl = this.hover?.sec.el as HTMLElement | null | undefined;
    if (!g && this.hover && !hoverEl) this.hover = null;
    if (!g && this.hover && hoverEl) {
      const h = this.hover;
      toSection(hoverEl.getBoundingClientRect());
      const k = this.tool.kind;
      const r = k === "eraser" ? this.tool.eraserSize / 2 : k === "highlighter" ? this.tool.hlSize / 2 : Math.max(this.tool.penSize / 2, 1.5);
      ctx.beginPath();
      ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
      if (k === "pen") {
        ctx.fillStyle = this.tool.penColor + "99";
        ctx.fill();
      } else {
        ctx.strokeStyle = "rgba(100,116,139,0.8)";
        ctx.lineWidth = 1 / this.zoom;
        ctx.stroke();
      }
    }
  }
}

/**
 * A selection move limited to the page: the box stays within the page width and the section's
 * height. A box already past an edge may stay there but not go further out.
 */
export function clampMove(b: Box, dx: number, dy: number, height: number): [number, number] {
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, Math.min(0, lo)), Math.max(0, hi));
  return [clamp(dx, -b.minX, PAGE_WIDTH - b.maxX), clamp(dy, -b.minY, height - b.maxY)];
}

function inBox(b: Box, x: number, y: number, pad: number) {
  return x >= b.minX - pad && x <= b.maxX + pad && y >= b.minY - pad && y <= b.maxY + pad;
}

/** How far a duplicate lands from its original, down and to the right (page units). */
const DUPLICATE_OFFSET = 24;

function pick(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = o[k];
  return out;
}

/** Whether `d` still has every field as in `fields`. */
function holds(d: Record<string, unknown>, fields: Record<string, unknown>) {
  return Object.keys(fields).every((k) => JSON.stringify(d[k]) === JSON.stringify(fields[k]));
}

const startOf = (r: StrokeEntity | ImageEntity) => (r.kind === "stroke" ? [r.data.pts[0] ?? 0, r.data.pts[1] ?? 0] : [r.data.x, r.data.y]);

/** A row where it shows on its page, or null when it's folded away; and as it's kept (SectionHandle.ink). */
const shown = <T extends StrokeEntity | ImageEntity>(sec: SectionHandle | null, row: T): T | null => (sec?.ink ? sec.ink().shown(row) : row);
const stored = <T extends StrokeEntity | ImageEntity>(sec: SectionHandle | null, row: T): T => sec?.ink?.().stored(row) ?? row;

/** The rectangle from a loop's first point to its last, as a loop. */
function rectPoly(poly: number[][]): number[][] {
  if (!poly.length) return poly;
  const [[x0, y0], [x1, y1]] = [poly[0], poly[poly.length - 1]];
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

/** A box kept on a page `height` tall; null when nothing of it is. */
function clipBox(b: Box, height: number): Box | null {
  const c = { minX: Math.max(0, b.minX), minY: Math.max(0, b.minY), maxX: Math.min(PAGE_WIDTH, b.maxX), maxY: Math.min(height, b.maxY) };
  return c.maxX > c.minX && c.maxY > c.minY ? c : null;
}

function shiftPts(src: number[], dx: number, dy: number) {
  const pts = src.slice();
  for (let i = 0; i < pts.length; i += STROKE_STRIDE) {
    pts[i] += dx;
    pts[i + 1] += dy;
  }
  return pts;
}

function shift(b: Box, dx: number, dy: number): Box {
  return { minX: b.minX + dx, maxX: b.maxX + dx, minY: b.minY + dy, maxY: b.maxY + dy };
}
