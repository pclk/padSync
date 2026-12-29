import { useRef, useState } from "react";
import type { Divider } from "@/lib/lesson-spacing";
import { PAGE_WIDTH } from "@/lib/types";
import type { PageLines } from "./page-lines";

interface Drag { start: number; d: Divider; id: number; dy: number }

/** A dotted line across the page, pad and all, wherever a question starts or ends. It's under the ink, on the
 *  handle's own line: what's written above it stays with what's above. PageLinesLayer.swift draws the same. */
export function QuestionLines({ dividers, column }: { dividers: Divider[]; column: number }) {
  const between = dividers.filter(d => d.rule !== undefined);
  if (!between.length) return null;
  return <svg aria-hidden data-question-lines data-page-overlay width="1" height="1" className="pointer-events-none absolute left-0 top-0 overflow-visible"
    fill="none" stroke="#818cf8" strokeWidth="2.2" strokeLinecap="round" strokeDasharray="0 7">
    {between.map(d => <path key={d.key} d={`M4 ${d.rule}H${column - 2}M${column + 40} ${d.rule}H${PAGE_WIDTH - 4}`} />)}
  </svg>;
}

/** Finger/mouse grips. A Pencil press here still starts its stroke on the ink surface. */
export function LessonDividers({ page, column, zoom, pen }: {
  page: PageLines; column: number; zoom: number; pen: (e: PointerEvent) => void;
}) {
  const last = useRef({ key: "", time: -Infinity });
  const [drag, setDrag] = useState<Drag | null>(null);
  const line = page.lineHeight;
  const snap = (d: Divider, dy: number) => Math.max(-d.space, Math.round(dy / line) * line);
  return <>
    {page.dividers.map((d, i) => (
      <button key={d.key} type="button" data-page-overlay data-spacing={d.key}
        className="absolute z-10 grid cursor-ns-resize touch-none select-none place-items-center"
        style={{ left: column - 4, top: (d.rule ?? d.y) - 22, width: 44, height: 44 }}
        aria-label={`Fit writing space after block ${i + 1}`}
        title="Drag to adjust writing space · Double-click to fit · ↑/↓ for one line"
        onPointerDown={e => {
          if (e.pointerType === "pen") return pen(e.nativeEvent);
          if (e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({ start: e.clientY, d, id: e.pointerId, dy: 0 });
        }}
        onPointerMove={e => {
          if (drag?.id === e.pointerId) setDrag({ ...drag, dy: (e.clientY - drag.start) / zoom });
        }}
        onPointerCancel={() => setDrag(null)}
        onLostPointerCapture={() => setDrag(null)}
        onPointerUp={e => {
          if (drag?.id !== e.pointerId) return;
          setDrag(null);
          if (drag.d.y !== d.y) return;
          const dy = (e.clientY - drag.start) / zoom;
          if (Math.abs(dy) >= 6) {
            last.current.time = -Infinity;
            const delta = snap(d, dy);
            if (delta) page.resize(d, delta);
          } else if (last.current.key === d.key && e.timeStamp - last.current.time < 450) {
            last.current.time = -Infinity;
            page.resize(d);
          } else last.current = { key: d.key, time: e.timeStamp };
        }}
        onClick={e => { if (!e.detail) page.resize(d); }}
        onKeyDown={e => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            page.resize(d, e.key === "ArrowUp" ? -line : line);
          }
        }}>
        <svg width="30" height="18" viewBox="0 0 30 18" aria-hidden>
          <rect width="30" height="18" rx="6" fill={d.space ? "#e0e7ff" : "#f1f5f9"} />
          <path d="M8 7h14M8 11h14" stroke={d.space ? "#4338ca" : "#71839b"} strokeLinecap="round" strokeWidth="1.8" />
        </svg>
      </button>
    ))}
    {drag && <div data-page-overlay className="pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-indigo-500"
      style={{ top: drag.d.y + snap(drag.d, drag.dy) }} />}
    {page.spacingError && <div role="alert" data-page-overlay className="absolute z-10 rounded bg-white p-2 text-sm text-red-700"
      style={{ left: column, top: page.spacingError }}>Couldn’t save writing space. Try again.</div>}
  </>;
}
