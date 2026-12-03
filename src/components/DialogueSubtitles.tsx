"use client";

import { useEffect, useMemo, useState } from "react";
import { captionProgress, dialogueFrame, wordStarts, type DialogueStatusData } from "@/lib/dialogue";
import { onRoomFrame, serverNow } from "@/lib/sync-socket";
import { PHASE_LABEL } from "./DialogueControl";

// Dialogue mode's subtitles (src/lib/dialogue.ts), on every device with the notebook open: what
// the AI is saying (or what you said, while it thinks), in a translucent strip at the bottom of
// the screen that lets touches through, so it never gets in the way of writing. A sentence shows
// as soon as it is known, unlit, and each word lights up as the voice says it (karaoke).

/** How long to wait for a device to start listening before saying none is. */
const NOBODY_MS = 6000;

/** The last dialogue status another device sent as a room frame for this notebook (freshestDialogueStatus). */
export function useDialogueFrame(notebookId: string) {
  const [frame, setFrame] = useState<{ notebookId: string; status: DialogueStatusData } | null>(null);
  useEffect(
    () =>
      onRoomFrame((f) => {
        const status = dialogueFrame(f, notebookId);
        if (status) setFrame({ notebookId, status });
      }),
    [notebookId],
  );
  return frame?.notebookId === notebookId ? frame.status : null;
}

/** How far the caption's voice has got (0 to 1), redrawn every frame while it plays; null when untimed (all lit). */
function useCaptionProgress(status: DialogueStatusData | null) {
  const voice = status?.voice;
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    if (!voice) return;
    let frame = 0;
    const tick = () => {
      const p = captionProgress(voice, serverNow());
      setProgress(p);
      if (p < 1) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [voice]);
  if (voice) return progress;
  return status?.pending ? 0 : null;
}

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
  const caption = status?.caption ?? "";
  const words = useMemo(() => wordStarts(caption), [caption]);
  const progress = useCaptionProgress(status);
  if (!on) return null;
  const text = caption || (status ? PHASE_LABEL[status.phase] + "…" : nobody ? "No device is listening. Open this notebook on the Mac, with the dialogue mic on there." : "Starting dialogue…");
  return (
    <div aria-live="polite" data-dialogue-subtitles className="pointer-events-none fixed bottom-6 z-40 flex justify-center px-6" style={{ left, right }}>
      <p className={`max-w-2xl rounded-2xl bg-slate-900/90 px-5 py-2.5 text-center text-lg leading-snug text-white shadow-lift backdrop-blur-sm ${caption ? "" : "text-base text-white/80"}`}>
        {caption && progress !== null
          ? words.map((w, i) => (
              <span key={i} className={`transition-colors duration-150 ${w.at < progress ? "text-white" : "text-white/40"}`}>
                {i ? " " : ""}
                {w.word}
              </span>
            ))
          : text}
      </p>
    </div>
  );
}
