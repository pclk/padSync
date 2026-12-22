import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Link } from "react-router";
import type { ToolKind, ToolState } from "@/ink/controller";
import { PagePicker, type PageNavigation } from "./NotebookNavigation";
import { NotebookGlyph } from "./NotebookGlyph";
import { usePopover } from "./chat/Popover";
import { SyncBadge } from "./SyncBadge";
import { Icon, type IconName } from "./Icons";
import { useLassoIcon } from "@/lib/settings";
import { PenSettings } from "./PenSettings";
import { RailSettings } from "./RailSettings";
import { anchorOf, type PopoverAnchor } from "./popover";
import { dockStrip, tapZonePadding } from "./rail-dock";
import { ToolCircle } from "./ToolCircle";
import { RadialFan, fanAt, promptItems, useFanPress } from "./RadialFan";
import type { ChatPrompt } from "@/lib/prompts";
import { DESKTOP_BAR_H, SIDEBAR_W, TOOLBAR_H, type ToolbarVariant } from "@/lib/notebook-viewport";
import { DialogueGlyph, PHASE_LABEL, dialogueAction, type DialogueButtonState } from "./DialogueControl";
import { CIRCLE_KEYS, DEFAULT_RAIL, visibleItems, type RailItem, type RailLayout } from "@/lib/rail-layout";
import { LAYOUT_MODES, type LayoutMode } from "@/lib/layout-mode";

export const PEN_COLORS = ["#111827", "#1d4ed8", "#dc2626", "#047857", "#7c3aed"];
/** The pen colours by name, for the lasso's colour fan. */
export const PEN_COLOR_NAMES: Record<string, string> = { "#111827": "Black", "#1d4ed8": "Blue", "#dc2626": "Red", "#047857": "Green", "#7c3aed": "Purple" };
const HL_COLORS = ["#facc15", "#4ade80", "#f472b6", "#60a5fa"];
const PEN_SIZES = [2.2, 3.4, 5.5];
const HL_SIZES = [14, 22, 32];
const ERASER_SIZES = [12, 24, 48];
const COLOR_SLOTS = Math.max(PEN_COLORS.length, HL_COLORS.length);
const LAYOUT_LABEL: Record<LayoutMode, string> = { drawing: "Drawing", half: "Half", chat: "Chat" };
const TOOLS: { kind: ToolKind; label: string; icon: IconName; key: string }[] = [
  { kind: "pen", label: "Pen", icon: "pen", key: "P" },
  { kind: "highlighter", label: "Highlighter", icon: "highlighter", key: "H" },
  { kind: "eraser", label: "Eraser", icon: "eraser", key: "E" },
  { kind: "lasso", label: "Lasso", icon: "lasso", key: "L" },
  { kind: "text", label: "Text", icon: "text", key: "T" },
];

interface Props {
  pages?: PageNavigation;
  layout?: { mode: LayoutMode; setMode: (mode: LayoutMode) => void };
  notebookId?: string;
  title: string;
  tool: ToolState;
  setTool: (t: ToolState) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  zoom: number;
  onZoomReset: () => void;
  panelOpen: boolean;
  onTogglePanel: () => void;
  /** Annotation packs only: show just the question pages (see lib/pack.ts). */
  questionsOnly?: boolean;
  onToggleQuestions?: () => void;
  /** The handwriting layer switcher (FT-037). */
  layers?: (compact: boolean) => ReactNode;
  /** "rail" floats over the page (iPad); "sidebar" docks at the left edge (Mac). */
  variant?: ToolbarVariant;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  /** The iPad rail's items and dock, from its settings popover. */
  rail?: RailLayout;
  setRail?: (l: RailLayout) => void;
  /** Width covered at the right edge (the side panel), so a right-docked rail sits beside it. */
  rightInset?: number;
  /** The prompt menu's chat prompts, and what picking one does. */
  prompts?: ChatPrompt[];
  onPrompt?: (p: ChatPrompt) => void;
  /** Dialogue mode's toggle (iPad rail and circles); no mic item without it. */
  dialogue?: DialogueButtonState;
}

export function Toolbar(p: Props) {
  const { tool, setTool } = p;
  const colors = tool.kind === "highlighter" ? HL_COLORS : PEN_COLORS;
  const color = tool.kind === "highlighter" ? tool.hlColor : tool.penColor;
  const sizes = tool.kind === "highlighter" ? HL_SIZES : tool.kind === "eraser" ? ERASER_SIZES : PEN_SIZES;
  const size = tool.kind === "highlighter" ? tool.hlSize : tool.kind === "eraser" ? tool.eraserSize : tool.penSize;
  const rail = p.rail ?? DEFAULT_RAIL;
  const edge = p.variant === "sidebar" ? "left" : rail.dock;
  // Tapping the pen again while it is selected opens its settings (smoothness, pressure).
  const [penMenu, setPenMenu] = useState<PopoverAnchor | null>(null);
  const closePenMenu = useCallback(() => setPenMenu(null), []);
  const penMenuOpen = penMenu !== null && tool.kind === "pen";
  const [railMenu, setRailMenuState] = useState<PopoverAnchor | null>(null);
  // The settings tab to open on: Prompts when the prompt menu had none to show.
  const [railTab, setRailTab] = useState<"toolbar" | "prompts">("toolbar");
  const setRailMenu = (a: PopoverAnchor | null | ((m: PopoverAnchor | null) => PopoverAnchor | null), tab: "toolbar" | "prompts" = "toolbar") => {
    setRailTab(tab);
    setRailMenuState(a);
  };
  const closeRailMenu = useCallback(() => setRailMenuState(null), []);
  // Move mode for the circle style: drag the circles anywhere; Done ends it.
  const [arranging, setArranging] = useState(false);
  // Hiding the tool in use leaves you with the pen rather than an invisible selection.
  const setRail = (l: RailLayout) => {
    p.setRail?.(l);
    if (l.hidden.includes(tool.kind)) setTool({ ...tool, kind: "pen" });
    // The settings stay open while the rail moves or changes, so they follow its gear once it has.
    requestAnimationFrame(() => {
      const gear = document.querySelector<HTMLElement>("[data-rail-settings]");
      const at = l.style === "circle" ? l.free.tools : undefined;
      if (gear) setRailMenuState((m) => (m ? anchorOf(gear, at ? (at[0] < 0.5 ? "left" : "right") : l.dock) : m));
    });
  };
  const showColors = tool.kind === "pen" || tool.kind === "highlighter";
  const showSizes = showColors || tool.kind === "eraser";

  const setColor = (c: string) => setTool(tool.kind === "highlighter" ? { ...tool, hlColor: c } : { ...tool, penColor: c });
  const setSize = (s: number) =>
    setTool(tool.kind === "highlighter" ? { ...tool, hlSize: s } : tool.kind === "eraser" ? { ...tool, eraserSize: s } : { ...tool, penSize: s });
  const pick = (kind: ToolKind, button: HTMLElement) => {
    if (kind === "pen" && tool.kind === "pen") {
      setRailMenu(null);
      setPenMenu(penMenuOpen ? null : anchorOf(button, edge));
      return;
    }
    setPenMenu(null);
    setTool({ ...tool, kind });
  };
  const tools: ToolControls = { tool, colors, color, sizes, size, showColors, showSizes, penMenuOpen, pick, setColor, setSize };

  const nav: NavControls = {
    rightInset: p.rightInset,
    pages: p.pages,
    title: p.title,
    zoom: p.zoom,
    onZoomReset: p.onZoomReset,
    layout: p.layout,
    panelOpen: p.panelOpen,
    onTogglePanel: p.onTogglePanel,
    questionsOnly: p.questionsOnly,
    onToggleQuestions: p.onToggleQuestions,
    layers: p.layers,
  };
  return (
    <>
      {p.variant !== "sidebar" && <FloatingNav {...nav} />}

      {p.variant === "sidebar" ? (
        <ToolSidebar {...tools} {...nav} notebookId={p.notebookId} open={p.sidebarOpen ?? true} onToggle={p.onToggleSidebar} canUndo={p.canUndo} canRedo={p.canRedo} onUndo={p.onUndo} onRedo={p.onRedo} />
      ) : rail.style === "circle" ? (
        <ToolCircle
          {...tools}
          selectTool={(kind) => {
            setPenMenu(null);
            setTool({ ...tool, kind });
          }}
          canUndo={p.canUndo}
          canRedo={p.canRedo}
          onUndo={p.onUndo}
          onRedo={p.onRedo}
          rail={rail}
          rightInset={p.rightInset ?? 0}
          onPenSettings={(circle, at) => {
            setRailMenu(null);
            setPenMenu(anchorOf(circle, at));
          }}
          onSettings={(circle, at, tab) => {
            setPenMenu(null);
            setRailMenu(anchorOf(circle, at), tab);
          }}
          prompts={p.prompts ?? []}
          onPrompt={p.onPrompt ?? (() => {})}
          arranging={arranging}
          setRail={setRail}
          dialogue={p.dialogue}
        />
      ) : (
        <ToolRail
          {...tools}
          canUndo={p.canUndo}
          canRedo={p.canRedo}
          onUndo={p.onUndo}
          onRedo={p.onRedo}
          rail={rail}
          rightInset={p.rightInset ?? 0}
          prompts={p.prompts ?? []}
          onPrompt={p.onPrompt ?? (() => {})}
          onNoPrompts={(button) => setRailMenu(anchorOf(button, rail.dock), "prompts")}
          dialogue={p.dialogue}
          settingsOpen={railMenu !== null}
          onSettings={(button) => {
            setPenMenu(null);
            setRailMenu(railMenu ? null : anchorOf(button, rail.dock));
          }}
        />
      )}
      {penMenuOpen && <PenSettings tool={tool} setTool={setTool} anchor={penMenu} onClose={closePenMenu} />}
      {railMenu && (
        <RailSettings
          key={railTab}
          layout={rail}
          setLayout={setRail}
          anchor={railMenu}
          onClose={closeRailMenu}
          initialTab={railTab}
          onArrange={() => {
            setRailMenu(null);
            setPenMenu(null);
            setArranging(true);
          }}
        />
      )}
      {arranging && rail.style === "circle" && p.variant !== "sidebar" && (
        <div role="status" className="fixed inset-x-0 top-[4.25rem] z-50 flex justify-center px-3">
          <div className="card flex max-w-full items-center gap-2 py-1.5 pl-4 pr-1.5 shadow-lift">
            <span className="min-w-0 text-sm text-slate-700">Drag the circles where you want them</span>
            <button className="btn btn-ghost h-11 px-3" disabled={!CIRCLE_KEYS.some((k) => rail.free[k])} onClick={() => setRail({ ...rail, free: {} })}>
              Dock them
            </button>
            <button className="btn btn-primary h-11 px-4" onClick={() => setArranging(false)}>
              Done
            </button>
          </div>
        </div>
      )}
    </>
  );
}

interface ToolControls {
  tool: ToolState;
  colors: string[];
  color: string;
  sizes: number[];
  size: number;
  showColors: boolean;
  showSizes: boolean;
  penMenuOpen: boolean;
  pick: (kind: ToolKind, button: HTMLElement) => void;
  setColor: (c: string) => void;
  setSize: (s: number) => void;
}
interface HistoryControls {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

const toolTitle = (t: (typeof TOOLS)[number]) => (t.kind === "pen" ? `${t.label} (${t.key}) — tap again for settings` : `${t.label} (${t.key})`);
const penAttrs = (t: (typeof TOOLS)[number], open: boolean) =>
  t.kind === "pen" ? { "data-pen-tool": "", "aria-haspopup": "dialog" as const, "aria-expanded": open } : {};

interface RailControls {
  prompts: ChatPrompt[];
  onPrompt: (p: ChatPrompt) => void;
  /** The prompt button was pressed with no prompts to show. */
  onNoPrompts: (button: HTMLElement) => void;
  rail: RailLayout;
  rightInset: number;
  settingsOpen: boolean;
  onSettings: (button: HTMLElement) => void;
  dialogue?: DialogueButtonState;
}

/** How far past a control's edge a tap still counts as that control, in CSS px. */
const TAP_REACH = 32;
/** A press that moves further than this is a scroll, not a tap. */
const TAP_SLOP = 10;

/**
 * Taps that land on the rail but not on a button (its padding, the gaps between buttons, or the
 * invisible margin around it) go to the closest enabled button within TAP_REACH, so a finger
 * that is a little off still hits something. Presses on a button are left to the button.
 */
function useGenerousTaps() {
  const down = useRef<{ id: number; x: number; y: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    down.current = (e.target as Element).closest("button, input, label") ? null : { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLElement>) => {
    const d = down.current;
    down.current = null;
    if (!d || d.id !== e.pointerId || Math.hypot(e.clientX - d.x, e.clientY - d.y) > TAP_SLOP) return;
    const best = nearestButton(e.currentTarget, e.clientX, e.clientY);
    if (best) {
      e.preventDefault();
      best.click();
    }
  };
  const onPointerCancel = () => (down.current = null);
  return { onPointerDown, onPointerUp, onPointerCancel };
}

export function nearestButton(root: HTMLElement, x: number, y: number): HTMLButtonElement | null {
  let best: HTMLButtonElement | null = null;
  let bestD = TAP_REACH;
  for (const b of root.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")) {
    if (b.closest('[aria-hidden="true"]')) continue;
    const r = b.getBoundingClientRect();
    const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
    if (d <= bestD) [best, bestD] = [b, d];
  }
  return best;
}

function ToolRail({ tool, colors, color, sizes, size, showColors, showSizes, penMenuOpen, pick, setColor, setSize, canUndo, canRedo, onUndo, onRedo, rail, rightInset, settingsOpen, onSettings, prompts, onPrompt, onNoPrompts, dialogue }: ToolControls & HistoryControls & RailControls) {
  const lassoIcon = useLassoIcon();
  const row = rail.dock === "bottom";
  const taps = useGenerousTaps();
  // Runs of tools stay together; colours, sizes and undo/redo are each their own group.
  const groups: RailItem[][] = [];
  for (const item of visibleItems(rail).filter((i) => i !== "dialogue" || dialogue)) {
    const last = groups[groups.length - 1];
    if (TOOLS.some((t) => t.kind === item) && last && TOOLS.some((t) => t.kind === last[0])) last.push(item);
    else groups.push([item]);
  }
  const flow = row ? "flex-row" : "flex-col";
  const divider = row ? "border-l border-slate-100 pl-2" : "border-t border-slate-100 pt-2";

  const renderGroup = (group: RailItem[]) => {
    const item = group[0];
    if (item === "colors") {
      // Colour and size slots are always laid out (hidden when the tool has none) so the rail
      // keeps one size and nothing moves under your finger when you switch tools. Each swatch's
      // button is bigger than its dot, so the dot needn't be hit exactly.
      return (
        <div className={`flex ${flow} items-center ${showColors ? "" : "invisible"}`} aria-hidden={!showColors}>
          {Array.from({ length: COLOR_SLOTS }, (_, i) => {
            const c = colors[i];
            if (!c) return <span key={`empty${i}`} className="flex h-9 w-11"><span className="h-7 w-7" /></span>;
            return (
              <button key={c} onClick={() => setColor(c)} tabIndex={showColors ? 0 : -1} className="flex h-9 w-11 items-center justify-center" aria-label={`Color ${c}`}>
                <span className={`h-7 w-7 rounded-full ring-offset-2 transition-shadow ${color === c ? "ring-2 ring-slate-400" : "ring-1 ring-black/10"}`} style={{ background: c }} />
              </button>
            );
          })}
        </div>
      );
    }
    if (item === "sizes") {
      return (
        <div className={`flex ${flow} items-center gap-0.5 ${showSizes ? "" : "invisible"}`} aria-hidden={!showSizes}>
          {sizes.map((s, i) => (
            <button
              key={i}
              onClick={() => setSize(s)}
              tabIndex={showSizes ? 0 : -1}
              className={`flex h-10 w-11 items-center justify-center rounded-lg ${size === s ? "bg-slate-100 ring-1 ring-slate-300" : "hover:bg-slate-50"}`}
              aria-pressed={size === s}
              aria-label={`Size ${i + 1}`}
            >
              <span className="rounded-full bg-slate-700" style={{ width: 23, height: 2 + i * 3 }} />
            </button>
          ))}
        </div>
      );
    }
    if (item === "prompts") return <PromptButton prompts={prompts} onPrompt={onPrompt} onEmpty={onNoPrompts} />;
    if (item === "dialogue") {
      if (!dialogue) return null;
      return (
        <button className="flex h-11 w-11 items-center justify-center rounded-full text-lg text-slate-600" onClick={dialogue.onPress} aria-pressed={dialogue.on} aria-label={`${dialogueAction(dialogue)} (${PHASE_LABEL[dialogue.on ? dialogue.phase : "off"]})`} title={dialogueAction(dialogue)}>
          <DialogueGlyph state={dialogue} size={36} />
        </button>
      );
    }
    if (item === "history") {
      return (
        <div className={`flex ${flow}`}>
          <button className="icon-btn h-11 w-11 text-lg" disabled={!canUndo} onClick={onUndo} title="Undo (two-finger tap, ⌘Z)" aria-label="Undo">
            <Icon name="undo" />
          </button>
          <button className="icon-btn h-11 w-11 text-lg" disabled={!canRedo} onClick={onRedo} title="Redo (three-finger tap, ⇧⌘Z)" aria-label="Redo">
            <Icon name="redo" />
          </button>
        </div>
      );
    }
    return (
      <div className={`flex ${flow} gap-0.5`}>
        {group.map((kind) => {
          const t = TOOLS.find((x) => x.kind === kind)!;
          return (
            <button
              key={t.kind}
              title={toolTitle(t)}
              aria-label={t.label}
              aria-pressed={tool.kind === t.kind}
              {...penAttrs(t, penMenuOpen)}
              onClick={(e) => pick(t.kind, e.currentTarget)}
              className={`flex h-11 w-11 items-center justify-center rounded-xl text-lg transition-colors ${tool.kind === t.kind ? "bg-brand-600 text-on-accent shadow-sm" : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"}`}
            >
              {t.kind === "lasso" && lassoIcon !== "lasso" ? <Icon name={lassoIcon} /> : <NotebookGlyph name={t.kind} />}
            </button>
          );
        })}
      </div>
    );
  };

  // The tap zone's padding is the invisible margin where taps still reach the closest button.
  const strip = dockStrip(rail, rightInset);
  return (
    <div className={strip.className} style={strip.style} data-dock={rail.dock}>
      <div data-tap-zone="" className={`pointer-events-auto flex touch-manipulation ${tapZonePadding(rail)}`} {...taps}>
        <aside
          className={`tool-rail flex ${flow} items-center gap-2 rounded-2xl border border-slate-200/80 bg-white/90 p-1.5 shadow-lift backdrop-blur-md ${row ? "overflow-x-auto" : "overflow-y-auto"}`}
          style={row ? { maxWidth: `calc(100vw - ${rightInset}px - 1.5rem)` } : { maxHeight: `calc(100dvh - ${TOOLBAR_H}px - 1.5rem)` }}
          aria-label="Drawing tools"
        >
          {groups.map((g, i) => (
            <div key={g[0]} className={`shrink-0 ${i > 0 ? divider : ""}`}>
              {renderGroup(g)}
            </div>
          ))}
          <button
            className={`icon-btn h-9 w-11 shrink-0 text-base ${settingsOpen ? "bg-slate-100 text-slate-900" : ""}`}
            onClick={(e) => onSettings(e.currentTarget)}
            data-rail-settings=""
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
            aria-label="Toolbar settings"
            title="Toolbar settings"
          >
            <Icon name="settings" />
          </button>
        </aside>
      </div>
    </div>
  );
}

/**
 * The bar's prompt menu: a tap fans the chat prompts out around the button to be tapped; holding
 * it and dragging towards one picks it on release, as on the circle toolbar.
 */
function PromptButton({ prompts, onPrompt, onEmpty }: { prompts: ChatPrompt[]; onPrompt: (p: ChatPrompt) => void; onEmpty: (button: HTMLElement) => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const open = (sticky: boolean) => {
    const el = ref.current;
    if (!el) return null;
    // No prompts left: open the settings where they are added.
    if (!prompts.length) {
      onEmpty(el);
      return null;
    }
    const r = el.getBoundingClientRect();
    return fanAt(promptItems(prompts), [r.left + r.width / 2, r.top + r.height / 2], sticky);
  };
  const pick = (key: string) => {
    const pr = prompts.find((x) => x.id === key);
    if (pr) onPrompt(pr);
  };
  const press = useFanPress({ open: () => open(false), onPick: (item) => pick(item.key), onTap: () => press.setFan(press.fan ? null : open(true)) });
  return (
    <>
      <button
        ref={ref}
        className="icon-btn h-11 w-11 touch-none text-lg text-brand-700"
        aria-label="Chat prompts"
        title="Chat prompts: tap to choose, or hold and drag towards one"
        aria-haspopup="menu"
        aria-expanded={press.fan !== null}
        {...press.handlers}
        // A click with no pointer detail is the keyboard, or a near-miss tap the rail forwarded.
        onClick={(e) => e.detail === 0 && press.setFan(press.fan ? null : open(true))}
      >
        <Icon name="message" />
      </button>
      {press.fan && (
        <RadialFan
          fan={press.fan}
          label="Chat prompts"
          // The whole rail: its near-miss taps reach this button only on release.
          keep="[data-tap-zone]"
          onPick={(item) => {
            press.close();
            pick(item.key);
          }}
          onClose={press.close}
        />
      )}
    </>
  );
}

/**
 * The Mac's tools, docked under the header so they never cover the page. Expanded it names each
 * tool and shows colours and sizes; collapsed it keeps the tools and undo/redo as icons.
 */
function ToolSidebar({ tool, colors, color, sizes, size, showColors, showSizes, penMenuOpen, pick, setColor, setSize, canUndo, canRedo, onUndo, onRedo, open, onToggle, notebookId, ...nav }: ToolControls & HistoryControls & NavControls & { open: boolean; onToggle?: () => void; notebookId?: string }) {
  // A desktop browser with a mouse or trackpad (owner's answer H-097, P-44: a lighter fallback):
  // collapsed, the sidebar shows only the tool in use. Expanding it, or the keys (P, H, E, L, T,
  // ⌘Z), reach the rest. With touch or a pen it keeps every tool one tap away.
  const [fine] = useState(() => typeof window !== "undefined" && matchMedia("(pointer: fine)").matches && !matchMedia("(any-pointer: coarse)").matches);
  const compact = !open && fine;
  const lassoIcon = useLassoIcon();
  return (
    <aside
      className="tool-sidebar fixed bottom-0 left-0 z-30 flex flex-col gap-3 overflow-y-auto overflow-x-hidden bg-[var(--chrome-bg)] p-1.5 in-[body:has([data-guest-banner])]:pb-14 backdrop-blur-md transition-[width] duration-150 motion-reduce:transition-none"
      style={{ top: DESKTOP_BAR_H, width: open ? SIDEBAR_W.expanded : SIDEBAR_W.collapsed }}
      data-state={open ? "expanded" : "collapsed"}
      aria-label="Drawing tools"
    >
      <div className={`flex items-center ${open ? "justify-between" : "flex-col gap-1"}`}>
        {open && <span className="pl-2 text-sm font-semibold text-slate-800">Tools</span>}
        <button className="icon-btn h-9 w-9 text-lg" onClick={onToggle} aria-expanded={open} aria-label={open ? "Collapse tools" : "Expand tools"} title={open ? "Collapse sidebar (\\)" : "Expand sidebar (\\)"}>
          <Icon name="sidebar" />
        </button>
      </div>
      <div className="flex flex-col gap-1">

        {TOOLS.filter((t) => !compact || t.kind === tool.kind).map((t) => (
          <button
            key={t.kind}
            title={toolTitle(t)}
            aria-label={t.label}
            aria-pressed={tool.kind === t.kind}
            {...penAttrs(t, penMenuOpen)}
            onClick={(e) => pick(t.kind, e.currentTarget)}
            className={`flex h-10 shrink-0 items-center gap-2.5 rounded-xl text-sm transition-colors ${open ? "px-2.5" : "w-10 justify-center self-center"} ${tool.kind === t.kind ? "bg-brand-600 text-on-accent shadow-sm" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"}`}
          >
            {t.kind === "lasso" && lassoIcon !== "lasso" ? <Icon name={lassoIcon} className="shrink-0 text-lg" /> : <NotebookGlyph name={t.kind} className="text-xl" />}
            {open && <><span className="flex-1 truncate text-left font-medium">{t.label}</span><kbd className="text-xs opacity-60">{t.key}</kbd></>}
          </button>
        ))}
      </div>

      {open && showColors && (
        <div className="flex justify-between gap-1 border-t border-slate-100 px-1 pt-2.5">
          {colors.map((c) => (
            <button
              key={c}
              onClick={() => setColor(c)}
              className={`h-7 w-7 rounded-full ring-offset-2 transition-shadow ${color === c ? "ring-2 ring-slate-400" : "ring-1 ring-black/10"}`}
              style={{ background: c }}
              aria-label={`Color ${c}`}
            />
          ))}
        </div>
      )}
      {open && showSizes && (
        <div className="flex gap-1 px-1">
          {sizes.map((s, i) => (
            <button
              key={i}
              onClick={() => setSize(s)}
              className={`flex h-9 w-9 items-center justify-center rounded-lg ${size === s ? "bg-slate-100 ring-1 ring-slate-300" : "hover:bg-slate-50"}`}
              aria-pressed={size === s}
              aria-label={`Size ${i + 1}`}
            >
              <span className="rounded-full bg-slate-700" style={{ width: 23, height: 2 + i * 3 }} />
            </button>
          ))}
        </div>
      )}
      {!open && !compact && showColors && (
        <button className="mx-auto h-6 w-6 shrink-0 rounded-full ring-1 ring-black/10" style={{ background: color }} onClick={onToggle} aria-label="Colours and sizes" title="Colours and sizes" />
      )}

      {!compact && <div className={`flex border-t border-slate-100 pt-1 ${open ? "flex-row px-1" : "flex-col items-center"}`}>
        <button className="icon-btn h-10 w-10 text-lg" disabled={!canUndo} onClick={onUndo} title="Undo (⌘Z)" aria-label="Undo">
          <Icon name="undo" />
        </button>
        <button className="icon-btn h-10 w-10 text-lg" disabled={!canRedo} onClick={onRedo} title="Redo (⇧⌘Z)" aria-label="Redo">
          <Icon name="redo" />
        </button>
      </div>}

      <div className={`mt-auto flex flex-col gap-1 border-t border-slate-200 pt-2 ${open ? "" : "items-center"}`}>
        {notebookId && (
          <Link to={`/cards?notebook=${encodeURIComponent(notebookId)}`} className={`icon-btn h-9 shrink-0 text-lg ${open ? "w-auto gap-1 px-2 text-sm font-medium" : "w-9"}`} aria-label="Cards" title="This notebook's cards">
            <Icon name="cards" className="text-lg" />{open && <span>Cards</span>}
          </Link>
        )}

        {nav.layout && (open ? (
          <div role="group" aria-label="Layout" className="segmented w-full [&>button]:flex-1">
            {LAYOUT_MODES.map((mode) => <button key={mode} aria-pressed={nav.layout!.mode === mode} onClick={() => nav.layout!.setMode(mode)}>{LAYOUT_LABEL[mode]}</button>)}
          </div>
        ) : (
          <button
            className="icon-btn h-10 w-10 text-xs font-semibold"
            onClick={() => nav.layout!.setMode(LAYOUT_MODES[(LAYOUT_MODES.indexOf(nav.layout!.mode) + 1) % LAYOUT_MODES.length])}
            title={`Layout: ${nav.layout.mode} (click to change)`}
            aria-label={`Layout: ${nav.layout.mode}`}
          >
            <Icon name={nav.layout.mode === "drawing" ? "file" : nav.layout.mode === "half" ? "panel" : "message"} className="text-lg" />
          </button>
        ))}
        {!compact && nav.layers?.(!open)}
        {nav.onToggleQuestions && (
          <button className={`btn btn-ghost ${open ? "justify-start px-2.5" : "h-10 w-10 px-0"}`} aria-pressed={nav.questionsOnly} onClick={nav.onToggleQuestions} title="Show only question pages; the rest fold into bars">
            <Icon name="list" className="text-lg" />{open && <span>Questions only</span>}
          </button>
        )}
      </div>
    </aside>
  );
}

interface NavControls {
  rightInset?: number;
  pages?: PageNavigation;
  title: string;
  zoom: number;
  onZoomReset: () => void;
  layout?: Props["layout"];
  panelOpen: boolean;
  onTogglePanel: () => void;
  questionsOnly?: boolean;
  onToggleQuestions?: () => void;
  /** The handwriting layer switcher (LayerControl), given compact or not. */
  layers?: (compact: boolean) => ReactNode;
}

/** Leave room for the page and the open chat even in Split View. */
function FloatingNav(nav: NavControls) {
  const { ref, open, setOpen } = usePopover();
  return (
    <nav aria-label="Notebook" style={{ right: `clamp(0px, 100vw - 32rem, ${nav.rightInset ?? 0}px)` }}
      className="fixed top-3 left-0 z-40 mx-auto flex w-fit items-center gap-1 rounded-full border border-slate-200/80 bg-white p-1 shadow-lift">
      <Link to="/" className="icon-btn h-10 w-10 text-lg" aria-label="Library" title="Library">
        <Icon name="back" />
      </Link>
      {nav.pages && <PagePicker nav={nav.pages} touch />}
      <div ref={ref}>
        <button data-popover-trigger aria-label="More notebook controls" aria-expanded={open} onClick={() => setOpen(!open)}
          className="icon-btn size-10 min-[512px]:hidden"><Icon name="more" /></button>
        <div className={`items-center gap-1 max-[512px]:fixed max-[512px]:top-20 max-[512px]:right-3 max-[512px]:rounded-xl max-[512px]:border max-[512px]:border-slate-200 max-[512px]:bg-white max-[512px]:p-1 max-[512px]:shadow-lift ${open ? "flex" : "hidden min-[512px]:flex"}`}>
          <button className="btn btn-ghost btn-sm tabular-nums text-slate-500" onClick={nav.onZoomReset} title="Reset zoom">
            {Math.round(nav.zoom * 100)}%
          </button>
          <SyncBadge align="start" />
          {nav.layers?.(true)}
          {nav.onToggleQuestions && (
            <button className="icon-btn h-10 w-10 text-lg" aria-pressed={nav.questionsOnly} onClick={nav.onToggleQuestions} title="Show only question pages; the rest fold into bars" aria-label="Questions only">
              <Icon name="list" />
            </button>
          )}
        </div>
      </div>
      <button className="icon-btn h-10 w-10 text-lg" aria-pressed={nav.panelOpen} onClick={nav.onTogglePanel} title="Toggle side panel" aria-label="Toggle side panel">
        <Icon name="panel" />
      </button>
    </nav>
  );
}
