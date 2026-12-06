// Where the models differed (docs/developer/09-chat-and-voice.md, "Disagreements"): when the lead's sub-agents
// disagreed with it or each other, it ends its reply with a ```padsync-differences block naming
// each point: the sentence of its reply it's about, what each side said, what it decided, and what
// that rests on. The chat hides the block, marks those sentences, and lists the points under the
// reply. Support is where the evidence comes from, never a percentage: a quote in the student's own
// sources beats models agreeing, which beats nothing checked.

export type Support = "sources" | "models" | "unchecked";

export interface Difference {
  /** A sentence (or a phrase) of the reply, word for word. */
  claim: string;
  /** Each side: "lead" for the lead itself, or a sub-agent's task id ("t1"). */
  positions: { who: string; says: string }[];
  decided: string;
  support: Support;
}

export const DIFFERENCES_FENCE = "padsync-differences";
const FENCE_RE = new RegExp("\\n?```" + DIFFERENCES_FENCE + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?:\\n|$)|$)");
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : "");

/** The reply without its differences block, and the points in it (none when it's missing, unfinished or malformed). */
export function splitDifferences(output: string): { text: string; points: Difference[] } {
  const m = FENCE_RE.exec(output);
  if (!m) return { text: output, points: [] };
  const text = (output.slice(0, m.index) + output.slice(m.index + m[0].length)).trimEnd();
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]);
  } catch {
    // Still being written, or not JSON: hide it, show nothing.
    return { text, points: [] };
  }
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { points?: unknown })?.points) ? (raw as { points: unknown[] }).points : [];
  const points: Difference[] = [];
  for (const p of list.slice(0, 12)) {
    const r = (p ?? {}) as Record<string, unknown>;
    const claim = str(r.claim, 600);
    const positions = (Array.isArray(r.positions) ? r.positions : [])
      .map((x) => ({ who: str((x as Record<string, unknown>)?.who, 20), says: str((x as Record<string, unknown>)?.says, 1200) }))
      .filter((x) => x.who && x.says)
      .slice(0, 6);
    if (!claim || positions.length < 2) continue;
    const support: Support = r.support === "sources" || r.support === "models" ? r.support : "unchecked";
    points.push({ claim, positions, decided: str(r.decided, 1200), support });
  }
  return { text, points };
}

export const SUPPORT_LABEL: Record<Support, string> = {
  sources: "In your sources",
  models: "Models agree",
  unchecked: "Unchecked",
};

const norm = (s: string) => s.replace(/[*_`~]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Marks each point's sentence in the rendered reply: the first text node holding the start of the
 * claim gets a <mark data-difference="i">, so a tap opens the point. Claims that span formatting
 * are matched on their first words within one text node; a claim not found is only listed.
 */
export function markDifferences(root: HTMLElement, points: Difference[]): HTMLElement[] {
  const marks: HTMLElement[] = [];
  points.forEach((p, i) => {
    const words = norm(p.claim).split(" ").filter(Boolean);
    if (!words.length) return;
    // The claim's words with any spacing between them; its first dozen words when it runs across formatting.
    const pattern = (ws: string[]) => new RegExp(ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "i");
    const whole = pattern(words);
    const start = pattern(words.slice(0, 12));
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      if (n.parentElement?.closest("mark[data-difference], pre, code, .katex")) continue;
      const m = whole.exec(n.data) ?? start.exec(n.data);
      if (!m) continue;
      const range = root.ownerDocument.createRange();
      range.setStart(n, m.index);
      range.setEnd(n, m.index + m[0].length);
      const mark = root.ownerDocument.createElement("mark");
      mark.className = "chat-differs";
      mark.dataset.difference = String(i);
      mark.tabIndex = 0;
      mark.title = "The models differed here: tap to see each side";
      range.surroundContents(mark);
      marks.push(mark);
      break;
    }
  });
  return marks;
}
