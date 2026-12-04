import type { Bundle, BundleFile, ContextOptions, Raster } from "./context";

// Progressive hints grounded in the whole section (FT-031). A hint — from the prompt menu with or
// without a lasso — always sends the entire current section: its text, notes and hidden solution,
// and its render uncropped (never just the part on screen, which could leave out an assumption
// written at the top), split into tiles when tall so both ends stay legible. A lassoed area only
// adds a focus picture. The AI answers with a ladder of hints in a ```padsync-hints block; the
// chat shows its first rung, and each further one only when asked.

export const HINTS_FENCE = "padsync-hints";

export interface HintStep { level: number; prompt: string; kind: "question" | "nudge" | "next_step" }
export interface HintLadder {
  /** What in the section the hints rest on, e.g. "your assumption that n is odd, at the top". */
  groundedIn: string;
  steps: HintStep[];
}

/** The prompt menu's Hint (prompts.ts DEFAULT_PROMPTS) is answered this way. */
export const isHintPrompt = (p: { id: string }) => p.id === "hint";

/** How to answer, sent with the hint as `hint.md`. */
export const HINT_INSTRUCTIONS = [
  "How to answer the student's request for a hint:",
  "- Read the WHOLE section first: its printed text, everything written near the top (assumptions, definitions, what was given) and the working further down. The render may come in parts (`-part1`, `-part2`, …), top to bottom.",
  "- `focus.png`, when present, is an area the student lassoed: start from it, but use the whole section.",
  "- Give 2–4 hints, gentlest first: a guiding question, then a structural nudge, then the specific next step. Never state the final answer or quote the reference solution, even in the last hint.",
  `- Reply with a fenced block \`\`\`${HINTS_FENCE} containing JSON: { "groundedIn": "<what in the section the hints use, naming where it is>", "steps": [ { "level": 1, "kind": "question" | "nudge" | "next_step", "prompt": "…" } ] }. Nothing else outside the block. Maths in LaTeX inside \\( … \\).`,
].join("\n");

/**
 * The context of a hint: the one section, everything in it, uncropped. Whatever the chat's own
 * context (a screen-sized span, another scope), a hint always sees the whole section.
 */
export function hintContext(base: ContextOptions, sectionId: string): ContextOptions {
  return { ...base, scope: "sections", sectionIds: [sectionId], recentOnly: false, renders: true, notes: true, solutions: true, view: null };
}

/**
 * A hint's bundle: the section's, with how to answer (`hint.md`) and a lassoed area as a focus
 * picture — added, never instead of the section.
 */
export function hintBundle(bundle: Bundle, focus?: Raster | null): Bundle {
  const extra: BundleFile[] = [{ path: "hint.md", mime: "text/markdown", text: `# A hint, not a solution\n${HINT_INSTRUCTIONS}\n` }];
  if (focus) {
    extra.push({ path: "focus.md", mime: "text/markdown", text: "The student lassoed the area in `focus.png` when asking for this hint. Consider the ENTIRE section above and below it too.\n" });
    extra.push({ path: "focus.png", mime: "image/png", base64: focus.base64 });
  }
  const bytes = extra.reduce((n, f) => n + (f.text?.length ?? Math.ceil(((f.base64?.length ?? 0) * 3) / 4)), 0);
  return { ...bundle, files: [...bundle.files, ...extra], bytes: bundle.bytes + bytes };
}

/** The tallest part of a render sent as one picture (px): taller renders go in parts. */
export const MAX_RENDER_PART = 1800;
/** How much consecutive parts overlap, so a line cut at an edge is whole in one of them. */
export const PART_OVERLAP = 80;

/** Where to cut a render `height` px tall: each part's top and height. */
export function renderParts(height: number, max = MAX_RENDER_PART, overlap = PART_OVERLAP): { y: number; h: number }[] {
  if (height <= max) return [{ y: 0, h: height }];
  const out: { y: number; h: number }[] = [];
  for (let y = 0; ; y += max - overlap) {
    const h = Math.min(max, height - y);
    out.push({ y, h });
    if (y + h >= height) return out;
  }
}

const fence = new RegExp("\\n?```" + HINTS_FENCE + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?:\\n|$)|$)");
const KINDS: HintStep["kind"][] = ["question", "nudge", "next_step"];

/**
 * The reply without its hints block, and the ladder in it. A reply with no block (a model that
 * answered in plain text) becomes a ladder of its paragraphs or list items, so it's still shown
 * one at a time. While the reply streams, an unfinished block gives no ladder yet.
 */
export function splitHintLadder(output: string, o: { streaming?: boolean } = {}): { text: string; ladder: HintLadder | null } {
  const m = fence.exec(output);
  if (m) {
    const text = (output.slice(0, m.index) + output.slice(m.index + m[0].length)).trim();
    try {
      const raw = JSON.parse(m[1]) as Partial<HintLadder>;
      const steps = (Array.isArray(raw.steps) ? raw.steps : [])
        .map((s, i) => ({ level: i + 1, prompt: typeof s?.prompt === "string" ? s.prompt.trim() : "", kind: KINDS.includes(s?.kind as HintStep["kind"]) ? (s.kind as HintStep["kind"]) : i === 0 ? "question" : "nudge" }))
        .filter((s) => s.prompt)
        .slice(0, 6);
      if (steps.length) return { text, ladder: { groundedIn: typeof raw.groundedIn === "string" ? raw.groundedIn.trim() : "", steps } };
    } catch {
      // Unfinished (streaming) or malformed: nothing to show yet.
    }
    return { text, ladder: null };
  }
  if (o.streaming || !output.trim()) return { text: o.streaming ? "" : output, ladder: null };
  // Plain text: its list items, else its paragraphs, as the rungs.
  const items = output.split(/\n(?=\s*(?:\d+[.)]|[-*])\s)/).map((x) => x.replace(/^\s*(?:\d+[.)]|[-*])\s+/, "").trim()).filter(Boolean);
  const parts = items.length > 1 ? items : output.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  return { text: "", ladder: { groundedIn: "", steps: parts.slice(0, 6).map((prompt, i) => ({ level: i + 1, prompt, kind: i === 0 ? "question" : "nudge" })) } };
}
