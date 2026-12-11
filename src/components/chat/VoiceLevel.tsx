import { useEffect, useRef } from "react";

// The microphone's level while you speak (docs/performance-plan.md §2.7), so a recording visibly
// hears you. Bars are moved straight on the DOM each frame: the composer around it doesn't re-render.

const BARS = 5;
/** How much each bar answers the level, so they move a little apart. */
const SHAPE = [0.55, 0.85, 1, 0.8, 0.6];

export function VoiceLevel({ level, className = "" }: { level: () => number; className?: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const read = useRef(level);
  useEffect(() => {
    read.current = level;
  });
  useEffect(() => {
    if (typeof requestAnimationFrame !== "function") return;
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frame = 0;
    let smooth = 0;
    const tick = () => {
      const v = read.current();
      // Quick to rise, slower to fall, like a VU meter.
      smooth = v > smooth ? v : smooth * 0.85 + v * 0.15;
      const bars = box.current?.children;
      if (bars) for (let i = 0; i < bars.length; i++) (bars[i] as HTMLElement).style.transform = `scaleY(${Math.max(0.15, Math.min(1, smooth * SHAPE[i] * 1.4))})`;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <span ref={box} aria-hidden="true" data-voice-level className={`inline-flex h-4 items-center gap-0.5 ${className}`}>
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} className="h-full w-0.5 origin-center scale-y-[0.15] rounded-full bg-rose-500 transition-transform duration-75" />
      ))}
    </span>
  );
}
