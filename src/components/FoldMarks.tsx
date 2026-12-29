import type { FoldLine } from "@/lib/page-opening";

// What marks a page's drop-downs over the page. A line is a full-height row, which shows that something is
// behind it; a small one, on a page from before rows, runs on in dots to the column's edge instead. Where
// what's behind it has your own writing on it, dots go on into the pad in ink with a pencil at the end. A
// page drawn from its fold sheet gets the lines' arrows here too (the sheet has none). PageLinesLayer.swift
// draws the same on the iPad and in the Mac app.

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
            {!l.open && !l.row && right - l.end > 24 && <path d={`M${l.end + 11} ${y}H${right - 2}`} stroke={DOTS} {...dotted} />}
            {written && <path d={`M${from} ${y}H${to}`} stroke={INK} {...dotted} />}
            {written && <path d="M0 0L-2 -4H2ZM-2 -11.5h4v7h-4ZM-2 -14.5h4v2.2h-4Z" fill={INK} transform={`translate(${to + 9} ${y + 1}) rotate(45)`} />}
            {l.bare && l.row && <path d={l.open ? "M-5 2.5L0 -2.5L5 2.5" : "M-5 -2.5L0 2.5L5 -2.5"} stroke={l.color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" transform={`translate(${right - 23} ${l.y + l.h / 2})`} />}
            {l.bare && !l.row && <path d={l.open ? "M-4 -3H4L0 4Z" : "M-3 -4L4 0L-3 4Z"} fill={l.color} transform={`translate(${l.x + 4} ${l.mid})`} />}
          </g>
        );
      })}
    </svg>
  );
}
