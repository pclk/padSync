import type { FoldLine } from "@/lib/page-opening";

// What marks a page's drop-downs over the page: a closed line runs on in dots to the column's edge, so it
// shows that something is behind it; where that has your own writing on it, the dots go on into the pad in
// ink with a pencil at the end. A page drawn from its fold sheet gets the lines' triangles here too (the
// sheet has none). PageLinesLayer.swift draws the same on the iPad and in the Mac app.

const DOTS = "#8497ad", INK = "#2447a8";
const dotted = { strokeWidth: 2.2, strokeLinecap: "round", strokeDasharray: "0 7", fill: "none" } as const;

/** `hiding`: the lines (`n`) with writing folded away under them; `column`: the printed column's width. */
export function FoldMarks({ lines, hiding, column }: { lines: FoldLine[]; hiding: ReadonlySet<number>; column: number }) {
  if (!lines.length) return null;
  return (
    <svg aria-hidden data-fold-marks data-page-overlay width="1" height="1" className="pointer-events-none absolute left-0 top-0 overflow-visible">
      {lines.map((l) => {
        const y = l.mid + 3, right = l.x + l.w, from = Math.max(right, column) + 14, to = from + 72;
        const written = !l.open && hiding.has(l.n);
        return (
          <g key={l.key} data-line={l.n} data-written={written || undefined}>
            {!l.open && right - l.end > 24 && <path d={`M${l.end + 11} ${y}H${right - 2}`} stroke={DOTS} {...dotted} />}
            {written && <path d={`M${from} ${y}H${to}`} stroke={INK} {...dotted} />}
            {written && <path d="M0 0L-2 -4H2ZM-2 -11.5h4v7h-4ZM-2 -14.5h4v2.2h-4Z" fill={INK} transform={`translate(${to + 9} ${y + 1}) rotate(45)`} />}
            {l.bare && <path d={l.open ? "M-4 -3H4L0 4Z" : "M-3 -4L4 0L-3 4Z"} fill={l.color} transform={`translate(${l.x + 4} ${l.mid})`} />}
          </g>
        );
      })}
    </svg>
  );
}
