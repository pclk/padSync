import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { sectionSource } from "@/lib/export";
import type { Selection } from "@/ink/controller";
import type { PresenceEntity, ReadingData, SectionEntity } from "@/lib/types";
import { companionOf, readingContext } from "@/lib/reading";
import { addRenders, capRaster, cropSelection, gatherSections } from "@/lib/ask-bundle";
import type { InkGate } from "./useDialogue";
import {
  buildBundle,
  bundleSignature,
  DEFAULT_CONTEXT,
  type Bundle,
  type ContextOptions,
} from "@/lib/context";
import {
  BundlePreview,
  ContextControls,
  type TextSelection,
} from "@/components/ContextControls";
import type { ContextSummary } from "@/lib/chat-types";
import { focusedSection } from "@/lib/chat-ui";
import { useStoredState } from "@/lib/hooks";
import {
  isSectionSpan,
  readView,
  SECTION_SPAN_KEY,
  SECTION_SPANS,
  spanSectionIds,
  viewFor,
  viewFromRects,
  type ScreenView,
  type SectionSpan,
} from "@/lib/section-span";
import { deviceKind } from "@/lib/db";
import { courseOf, studyContext } from "@/lib/study";
import { conceptOf } from "@/lib/study-file";
import { isGuest } from "@/lib/guest";
import { cachedPlan, collectPlans, ensureSolutionPlan, planFile, planPending, wantsPlan } from "@/lib/solution-plan";
import { hintBundle, hintContext } from "@/lib/hints";
import { Icon, type IconName } from "../Icons";
import { usePopover } from "./Popover";
export interface ContextHandle {
  chooseScope(scope: ContextSummary["scope"]): void;
  /** `scope`: send this instead of what the picker is set to (a prompt menu prompt's own context).
   *  `text`: the text only, without renders of the pages (dialogue mode).
   *  `hint`: a hint's context — the whole section, uncropped, a lasso only as a focus (hints.ts).
   *  `ink`: with `textOnly` (a spoken turn), adds a picture of what's on screen of the section, at
   *  most 1600 px, when the gate says the handwriting changed (useDialogue.ts InkGate); the result's
   *  `ink` says which revision went, to mark once the turn is sent. */
  prepare(scope?: ContextSummary["scope"], text?: { textOnly?: boolean; hint?: boolean; ink?: InkGate }): Promise<{
    files: Bundle["files"];
    context: ContextSummary;
    options: { allowEdits: boolean };
    ink?: { sectionId: string; rev: string };
  }>;
}
export interface ContextProps {
  notebookId: string;
  notebookTitle: string;
  sections: SectionEntity[];
  current: SectionEntity | null;
  selection: Selection | null;
  sectionEl(id: string): HTMLElement | undefined;
  /** Where the iPad is: "This section" follows it while it is in this notebook. */
  ipad: PresenceEntity | null;
  /** The chat is on screen; while it isn't, nothing is marked as sent. */
  visible?: boolean;
  /** What a message would send from the notebook, for the editor to mark on the pages. */
  onTarget?: (t: ContextTarget | null) => void;
  /** Sent instead of the notebook picker's context, with `chip` in its place (the card view), and
   *  the empty chat's line and suggestions for that view. */
  source?: { command?(text: string): Promise<boolean>; chip: ReactNode; prepare: ContextHandle["prepare"]; intro?: { text: string; suggestions: string[] } };
  /** A book: in reading mode nothing past the furthest place read is sent (src/lib/reading.ts). */
  reading?: ReadingData | null;
}
/** The sections a message sends, and (for the iPad's screen) the part of each it shows. */
export interface ContextTarget {
  sectionIds: string[];
  view: ScreenView | null;
}
type Scope = ContextSummary["scope"];
/** The keys for SECTION_SPANS, in order: ⌥1 to ⌥4. */
const SPAN_KEYS = ["Digit1", "Digit2", "Digit3", "Digit4"];
const title = (s: SectionEntity | null, sections: SectionEntity[]) =>
  s ? (s.data.title ?? `Section ${sections.indexOf(s) + 1}`) : "No section";

export const ContextPicker = forwardRef<ContextHandle, ContextProps>(
  function ContextPicker(p, ref) {
    const { open, setOpen, ref: box } = usePopover();
    const [scope, setScope] = useState<Scope>("section");
    const [options, setOptions] = useState<ContextOptions>(DEFAULT_CONTEXT);
    const [ids, setIds] = useState<string[]>([]);
    // Highlighted text, with the section it came from: it counts only while that section is the
    // current one, so text picked in one section is never sent as another's.
    const [textAt, setTextAt] = useState<{ sectionId: string; sel: TextSelection } | null>(null);
    const [preview, setPreview] = useState<{
      sig: string;
      bundle: Bundle;
    } | null>(null);
    const [summary, setSummary] = useState("");
    const current = p.current;
    const focused = focusedSection(
      p.sections,
      current,
      p.ipad ? { notebookId: p.ipad.notebookId, sectionId: p.ipad.data.sectionId } : null,
      p.notebookId,
    );
    const focusedId = focused.section?.id ?? "";
    // On the Mac every notebook starts with exactly what the iPad shows (this window while no iPad
    // is here); another choice lasts until it is left. The iPad's own browser remembers its last one.
    const desktop = deviceKind() === "desktop";
    const [deskSpan, setDeskSpan] = useState<SectionSpan>("viewport");
    const [storedSpan, setStoredSpan] = useStoredState<SectionSpan>(SECTION_SPAN_KEY, "section");
    const [wantedSpan, setSpan] = desktop ? [deskSpan, setDeskSpan] : [storedSpan, setStoredSpan];
    const span = isSectionSpan(wantedSpan) ? wantedSpan : "section";
    // What the followed screen shows: the iPad's when following it, else this one's.
    const screen = () =>
      focused.fromIpad
        ? readView(p.ipad?.data.view)
        : typeof window === "undefined" ? null : viewFromRects(
            p.sections.flatMap((s) => {
              const el = p.sectionEl(s.id);
              return el ? [{ id: s.id, rect: el.getBoundingClientRect() }] : [];
            }),
            { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth },
          );
    // A problem page gets its hidden solution plan worked in the background (solution-plan.ts), for
    // the tutor to check steps against and the hint card's key moves.
    const currentSection = current;
    useEffect(() => {
      // Guest mode has no Mac to ask.
      if (!currentSection || isGuest()) return;
      const concept = conceptOf(currentSection);
      if (!wantsPlan(currentSection, concept)) return;
      let live = true;
      void ensureSolutionPlan(currentSection, concept).catch(() => {});
      const t = setInterval(() => {
        if (!live) return;
        if (!planPending(currentSection.id)) return clearInterval(t);
        void collectPlans().catch(() => {});
      }, 5000);
      return () => {
        live = false;
        clearInterval(t);
      };
    }, [currentSection]);
    const [source, setSource] = useState("");
    useEffect(() => {
      let live = true;
      if (current)
        void sectionSource(current, false).then((s) => {
          if (live) setSource(s);
        });
      return () => {
        live = false;
      };
    }, [current]);
    const [error, setError] = useState("");
    const currentId = current?.id ?? "";
    const text = textAt && textAt.sectionId === currentId ? textAt.sel : null;
    const { sections, notebookTitle } = p;
    const ctxFor = (sc: Scope): ContextOptions => {
      const view = sc === "section" && span === "viewport" ? screen() : null;
      const sectionIds = sc === "section" ? spanSectionIds(p.sections, focusedId, span, view) : ids;
      const companion = companionOf({ reading: p.reading ?? undefined });
      return {
        ...options,
        scope: sc === "selection" ? "selection" : sc === "notebook" ? "all" : "sections",
        sectionIds,
        view: sc === "section" ? viewFor(span, view, sectionIds) : null,
        ...(companion ? { reading: readingContext(p.notebookTitle, companion, p.sections, p.sections.findIndex((x) => x.id === focusedId)) } : {}),
      };
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const ctx: ContextOptions = useMemo(() => ctxFor(scope), [options, scope, focusedId, ids, span, p.ipad, p.sections, p.reading, p.notebookTitle]);
    // Marked on the pages: a selection shows as its own lasso box, and this screen's own view
    // is already what is in front of you, so only the iPad's screen is marked part by part.
    const target = useMemo((): ContextTarget | null => {
      if (scope === "none" || scope === "selection") return null;
      if (scope === "notebook") return { sectionIds: p.sections.slice(0, ctx.reading ? ctx.reading.reached + 1 : undefined).map((x) => x.id), view: null };
      return { sectionIds: ctx.sectionIds ?? [], view: focused.fromIpad ? (ctx.view ?? null) : null };
    }, [scope, ctx, p.sections, focused.fromIpad]);
    const { onTarget, visible } = p;
    useEffect(() => onTarget?.(visible === false ? null : target), [onTarget, visible, target]);
    useEffect(() => () => onTarget?.(null), [onTarget]);
    // ⌥1 to ⌥4 pick the section, + above, + below and the screen, like pressing the pills; by
    // the key's position, as Option turns digits into symbols on a Mac. While typing too.
    const pickSpan = (v: SectionSpan) => {
      setSpan(v);
      choose("section");
    };
    const pickRef = useRef(pickSpan);
    useEffect(() => {
      pickRef.current = pickSpan;
    });
    useEffect(() => {
      if (visible === false) return;
      const key = (e: KeyboardEvent) => {
        if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
        const i = SPAN_KEYS.indexOf(e.code);
        if (i < 0) return;
        e.preventDefault();
        pickRef.current(SECTION_SPANS[i].v);
      };
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
    }, [visible]);
    useEffect(() => {
      let live = true;
      // Nothing from the notebook needs none of its strokes read.
      void (scope === "none" ? Promise.resolve([]) : gatherSections(sections))
        .then((inputs) => {
          if (!live) return;
          if (scope === "none") {
            setSummary("Nothing from the notebook");
            return;
          }
          const bundle = buildBundle(
            {
              title: notebookTitle,
              sections: inputs,
              selection:
                scope === "selection"
                  ? { sectionId: currentId, text: text?.text }
                  : null,
            },
            { ...ctx, renders: false },
          );
          const renders =
            ctx.renders && scope !== "selection" ? bundle.sectionIds.length : 0;
          setSummary(
            bundle.error ??
              `${bundle.sectionIds.length} section${bundle.sectionIds.length === 1 ? "" : "s"} · ${renders} render${renders === 1 ? "" : "s"} · ~${(bundle.tokens + renders * 1200).toLocaleString()} tokens`,
          );
        })
        .catch((e) => {
          if (live) setError(String(e));
        });
      return () => {
        live = false;
      };
    }, [sections, notebookTitle, scope, ctx, currentId, text]);
    const scopeNow = scope;
    const previewNow = preview;
    // `override`: a prompt's own scope, sent as is, without the review a changed preview asks for.
    const prepare = async (sending: boolean, override?: Scope, textOnly = false, ink?: InkGate, inked?: { sectionId: string; rev: string }[]) => {
      const scope = override ?? scopeNow;
      // Built afresh: what's on the screen moves after the picker last looked.
      let ctx = textOnly ? { ...ctxFor(scope), renders: false, images: false } : ctxFor(scope);
      const preview = override ? null : previewNow;
      if (scope === "none") return { files: [], sectionIds: [], bytes: 0, tokens: 0, skipped: [] } as Bundle;
      const inputs = await gatherSections(p.sections);
      // A spoken turn: a picture of the screen's part of the section only when its ink changed.
      const inkTarget = textOnly && ink ? p.current : null;
      if (inkTarget) {
        const rev = inputs.find((x) => x.id === inkTarget.id)?.revision ?? "";
        if (ink!.decide(inkTarget.id, rev).attach) {
          const full = ctxFor(scope);
          ctx = { ...ctx, renders: true, images: full.images, view: viewFor("viewport", screen(), ctx.sectionIds) ?? full.view };
          inked?.push({ sectionId: inkTarget.id, rev });
        }
      }
      // The lasso's own section, which needn't be the one the screen is centred on (the lasso
      // circle's Ask AI can be used on a selection lower down).
      const lassoed = p.selection ? (p.sections.find((s) => s.id === p.selection!.sectionId) ?? null) : null;
      const target = scope === "selection" && lassoed ? lassoed : p.current;
      const lasso = p.selection && lassoed && p.selection.sectionId === target?.id ? p.selection : null;
      const key = [
        scope,
        text?.text,
        lasso ? [lasso.box, [...lasso.ids].sort()] : null,
      ];
      const sig = bundleSignature(p.notebookTitle, inputs, key, ctx);
      if (sending && preview?.sig === sig) return preview.bundle;
      const el = target && p.sectionEl(target.id);
      const selection =
        scope === "selection" && target
          ? {
              sectionId: target.id,
              // Highlighted text belongs to the screen's section; with another section's lasso, leave it out.
              text: target.id === p.current?.id ? text?.text : undefined,
              crop:
                lasso && el
                  ? await cropSelection(target, el, lasso.box, 2, {
                      notes: !ctx.notes,
                      images: !ctx.images,
                    })
                  : null,
            }
          : null;
      const bundle = buildBundle(
              {
                title: p.notebookTitle,
                sections: await Promise.all((await addRenders(
                  inputs,
                  p.sections,
                  ctx,
                  p.sectionEl,
                  selection,
                )).map(async (x) => (inkTarget && x.render ? { ...x, render: await capRaster(x.render).catch(() => x.render) } : x))),
                selection,
              },
              ctx,
            );
      if (bundle.error) throw new Error(bundle.error);
      if (sending && preview && preview.sig !== sig) {
        setPreview({ sig, bundle });
        setOpen(true);
        throw new Error(
          "Context changed. Review the refreshed preview, then send again.",
        );
      }
      if (!sending) setPreview({ sig, bundle });
      return bundle;
    };
    // A hint (FT-031): the lassoed section, else the one in front of you, whole and uncropped
    // whatever this picker is set to, its render in parts when tall; the lasso only as a focus.
    const prepareHint = async () => {
      const lassoed = p.selection ? (p.sections.find((x) => x.id === p.selection!.sectionId) ?? null) : null;
      const target = lassoed ?? p.current;
      if (!target) throw new Error("Open a section to ask for a hint.");
      const c = hintContext(ctxFor("section"), target.id);
      const el = p.sectionEl(target.id);
      const focus = lassoed && el ? await cropSelection(target, el, p.selection!.box, 2) : null;
      const inputs = await gatherSections(p.sections);
      const b = buildBundle({ title: p.notebookTitle, sections: await addRenders(inputs, p.sections, c, p.sectionEl, null, { tile: true }), selection: null }, c);
      if (b.error) throw new Error(b.error);
      return { bundle: hintBundle(b, focus), target };
    };
    const choose = (next: Scope) => {
      setScope(next);
      setPreview(null);
      if (next === "sections" && !ids.length && focusedId) setIds([focusedId]);
    };
    useImperativeHandle(ref, () => ({
      chooseScope: choose,
      async prepare(override, opts) {
        if (opts?.hint) {
          const { bundle: h, target: hs } = await prepareHint();
          const study = await studyContext(p.notebookId, hs.id).catch(() => null);
          const hplan = cachedPlan(hs);
          return {
            files: [...h.files, ...(study ? [study] : []), ...(hplan ? [planFile(hplan)] : [])],
            context: { scope: "section", sectionIds: h.sectionIds, label: `Hint · ${title(hs, p.sections)}, whole section · ~${h.tokens.toLocaleString()} tokens`, bytes: h.bytes, tokens: h.tokens },
            options: { allowEdits: false },
          };
        }
        const inked: { sectionId: string; rev: string }[] = [];
        const b = await prepare(true, override, opts?.textOnly, opts?.ink, inked);
        const scope = override ?? scopeNow;
        // A course concept's section also sends its study record and the phase's way of talking (lib/study.ts).
        const study = (scope === "section" || scope === "selection") && b.sectionIds.length === 1 ? await studyContext(p.notebookId, b.sectionIds[0]).catch(() => null) : null;
        // A problem's hidden solution plan, when worked already: the tutor's reference for checking steps.
        const one = b.sectionIds.length === 1 ? p.sections.find((x) => x.id === b.sectionIds[0]) : undefined;
        const plan = one && (scope === "section" || scope === "selection") ? cachedPlan(one) : null;
        // The course, so the Mac's figure tools can reach its documents (bridge/visual-compiler.ts).
        const course = scope === "none" ? null : await courseOf(p.notebookId).catch(() => null);
        const code = course?.data.course?.code;
        return {
          files: [...b.files, ...(study ? [study] : []), ...(plan ? [planFile(plan)] : []), ...(code ? [{ path: "course.json", mime: "application/json" as const, text: JSON.stringify({ code }) }] : [])],
          context: {
            scope,
            sectionIds: b.sectionIds,
            label:
              scope === "none"
                ? "No context"
                : scope === "section" && b.sectionIds.length === 1
                  ? `${title(p.sections.find((s) => s.id === b.sectionIds[0]) ?? focused.section, p.sections)} · ~${b.tokens.toLocaleString()} tokens`
                  : `${b.sectionIds.length} section${b.sectionIds.length === 1 ? "" : "s"} · ~${b.tokens.toLocaleString()} tokens`,
            bytes: b.bytes,
            tokens: b.tokens,
          },
          options: { allowEdits: ctx.allowEdits },
          ...(inked[0] ? { ink: inked[0] } : {}),
        };
      },
    }));
    const spanNote =
      span === "viewport" ? (focused.fromIpad ? "iPad screen" : "Screen") : span === "above" ? "+ above" : span === "below" ? "+ below" : "";
    const SCOPES: { v: Scope; icon: IconName; label: string; hint: string }[] = [
      {
        v: "section",
        icon: focused.fromIpad ? "tablet" : "file",
        label: focused.fromIpad ? "Section on the iPad" : "This section",
        hint: `${title(focused.section, p.sections)}${span === "section" ? "" : `, ${spanNote}`}`,
      },
      { v: "selection", icon: "lasso", label: "Selection", hint: "Highlighted text or lassoed ink" },
      { v: "sections", icon: "layers", label: "Pick sections", hint: ids.length ? `${ids.length} chosen` : "Choose which ones" },
      { v: "notebook", icon: "notebook", label: "Whole notebook", hint: `${p.sections.length} sections` },
      { v: "none", icon: "x", label: "No context", hint: "Just chat" },
    ];
    const active = SCOPES.find((s) => s.v === scope)!;
    const chip = scope === "sections" ? `${ids.length} section${ids.length === 1 ? "" : "s"}` : active.label;
    const sectionName = title(focused.section, p.sections);
    // An untitled page is named by its number, which alone reads as nothing: "Page 3" (P-05).
    const pageName = /^\d+$/.test(sectionName) ? `Page ${sectionName}` : sectionName;
    const chipLabel = scope === "section" ? (span === "viewport" ? spanNote : `${pageName}${spanNote ? ` ${spanNote}` : ""}`) : chip;
    return (
      <div ref={box} className="static flex min-w-0 flex-1 items-center gap-1.5">
        {/* One context chip (P-24): what goes with the message, in a few words; everything else in
            its menu. ⌥1–⌥4 still pick the section and what's around it. */}
        <button
          data-popover-trigger
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`Send with your message: ${chipLabel}`}
          title={summary}
          className={`flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors aria-expanded:bg-slate-100 pointer-coarse:h-10 pointer-coarse:text-sm ${scope === "none" ? "border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200" : "border-slate-200 text-slate-600 hover:bg-slate-100"}`}
          onClick={() => setOpen(!open)}
        >
          <Icon name={scope === "section" ? (focused.fromIpad ? "tablet" : "file") : active.icon} className="shrink-0" />
          <span className="truncate">{chipLabel}</span>
          <Icon name="chevronDown" className="shrink-0 opacity-60" />
        </button>
        {open && (
          <div
            role="dialog"
            aria-label="What to send with your message"
            className="absolute inset-x-0 bottom-full z-40 mb-2 max-h-[min(72vh,40rem)] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-2 text-sm shadow-lift"
          >
            <p className="px-2 pb-1 pt-0.5 text-xs font-semibold text-slate-700">Send with your message</p>
            <div role="radiogroup" aria-label="This section and around it" className="mx-1 mb-1.5 flex rounded-full border border-slate-200 p-0.5 text-xs font-medium">
              {SECTION_SPANS.map((s, i) => {
                const on = scope === "section" && span === s.v;
                const label = s.v === "viewport" ? (focused.fromIpad ? "iPad" : "Screen") : s.v === "section" ? "Section" : s.label;
                return (
                  <button
                    key={s.v}
                    role="radio"
                    aria-checked={on}
                    aria-keyshortcuts={`Alt+${i + 1}`}
                    title={`${
                      s.v === "viewport"
                        ? `Exactly what ${focused.fromIpad ? "the iPad" : "this screen"} shows, zoom included`
                        : s.v === "section"
                          ? `Only ${sectionName}${focused.fromIpad ? ", where the iPad is" : ""}`
                          : `${sectionName} and the section ${s.v}`
                    } (⌥${i + 1})`}
                    className={`flex flex-1 items-center justify-center gap-1 rounded-full px-2 py-1 transition-colors pointer-coarse:py-2 ${on ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}
                    onClick={() => pickSpan(s.v)}
                  >
                    {label}
                    <span className="kbd ml-0.5 tabular-nums">⌥{i + 1}</span>
                  </button>
                );
              })}
            </div>
            <div role="radiogroup" aria-label="Context scope" className="grid gap-0.5">
              {SCOPES.filter((s) => s.v !== "section").map((s) => (
                <button
                  key={s.v}
                  role="radio"
                  aria-checked={scope === s.v}
                  className={`flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-slate-100 pointer-coarse:py-2.5 ${scope === s.v ? "bg-slate-100" : ""}`}
                  onClick={() => choose(s.v)}
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
                    <Icon name={s.icon} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-slate-800">{s.label}</span>
                    <span className="block truncate text-xs text-slate-500">{s.hint}</span>
                  </span>
                  {scope === s.v && <Icon name="tick" className="shrink-0 text-brand-600" />}
                </button>
              ))}
            </div>
            {scope !== "none" && (
              <div className="mt-2 border-t border-slate-200 px-1 pt-2">
                <ContextControls
                  hideScope
                  hideCode
                  o={ctx}
                  set={(patch) => {
                    const { scope: s, ...rest } = patch;
                    setOptions({ ...options, ...rest });
                    if (s) choose(s === "all" ? "notebook" : s);
                  }}
                  sections={p.sections}
                  pickedIds={ids}
                  setPickedIds={setIds}
                  currentId={focusedId}
                  source={source}
                  textSel={text}
                  setTextSel={(sel) => setTextAt(sel ? { sectionId: currentId, sel } : null)}
                  lassoCount={p.selection?.ids.size ?? 0}
                  summary={summary}
                />
                <button
                  className="btn btn-ghost btn-sm mt-1 w-full"
                  onClick={() => {
                    void prepare(false).catch((e) => setError(String(e)));
                  }}
                >
                  Preview exactly what is sent
                </button>
              </div>
            )}
            {error && <p role="alert" className="px-2 text-xs text-rose-700">{error}</p>}
            {preview && (
              <BundlePreview
                bundle={preview.bundle}
                onClose={() => setPreview(null)}
              />
            )}
          </div>
        )}
      </div>
    );
  },
);
