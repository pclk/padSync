"use client";

import { useEffect, useState } from "react";
import type { DialogueStatusData } from "@/lib/dialogue";
import { PHASE_LABEL } from "./DialogueControl";

// Dialogue mode's subtitles (src/lib/dialogue.ts), on every device with the notebook open: what
// the AI is saying (or what you said, while it thinks), in a translucent strip at the bottom of
// the screen that lets touches through, so it never gets in the way of writing.

/** How long to wait for a device to start listening before saying none is. */
const NOBODY_MS = 6000;

/** `left`/`right`: what the toolbar and side panel cover, so the strip centres on the page. */
export function DialogueSubtitles({ on, status, left = 0, right = 0 }: { on: boolean; status: DialogueStatusData | null; left?: number; right?: number }) {
  const [nobody, setNobody] = useState(false);
  useEffect(() => {
    if (!on || status) return;
    const t = setTimeout(() => setNobody(true), NOBODY_MS);
    return () => {
      clearTimeout(t);
      setNobody(false);
    };
  }, [on, status]);
  if (!on) return null;
  const text = status?.caption || (status ? PHASE_LABEL[status.phase] + "…" : nobody ? "No device is listening. Open this notebook on the Mac, with the dialogue mic on there." : "Starting dialogue…");
  return (
    <div aria-live="polite" data-dialogue-subtitles className="pointer-events-none fixed bottom-6 z-40 flex justify-center px-6" style={{ left, right }}>
      <p className={`max-w-2xl rounded-2xl bg-slate-900/90 px-5 py-2.5 text-center text-lg leading-snug text-white shadow-lift backdrop-blur-sm ${status?.caption ? "" : "text-base text-white/80"}`}>{text}</p>
    </div>
  );
}
