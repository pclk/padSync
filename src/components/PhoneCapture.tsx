"use client";
import { useLiveQuery } from "dexie-react-hooks";
import { useEffect, useRef, useState } from "react";
import { useVoice } from "./chat/useVoice";
import { createPhotoCapture, createVoiceCapture, describeTarget, newCaptureId, pendingCaptures, resolveActiveSectionTarget, type CaptureTarget } from "@/lib/phone-capture";
import { listNotebooks, liveSections } from "@/lib/store";
import type { SectionEntity } from "@/lib/types";
import { Dialog } from "./Dialog";

/**
 * Sending a whiteboard photo or a voice note from the phone to a notebook page (FT-033). The page
 * the iPad or Mac is on is offered; another can be picked. The destination is fixed the moment the
 * photo or note is made, so it lands there even if the iPad turns the page before the phone is
 * back online.
 */
export function PhoneCapture({ onClose }: { onClose(): void }) {
  const [target, setTarget] = useState<CaptureTarget | null>(null);
  const [status, setStatus] = useState("");
  const [picking, setPicking] = useState(false);
  const started = useRef(0);
  useEffect(() => { void resolveActiveSectionTarget().then((t) => { setTarget(t); if (!t) setPicking(true); }); }, []);
  const pending = useLiveQuery(pendingCaptures, []);
  const notebooks = useLiveQuery(listNotebooks, []);
  const [pickNb, setPickNb] = useState("");
  const pickSections = useLiveQuery(async (): Promise<SectionEntity[]> => (pickNb ? liveSections(pickNb) : []), [pickNb]);

  const voice = useVoice({
    onAudio: async (audio, took) => {
      if (!target) return;
      try {
        await createVoiceCapture(audio, target, took.durationMs || Date.now() - started.current, newCaptureId());
        setStatus(`Voice note saved for ${target.notebookTitle} · ${target.sectionTitle}${navigator.onLine ? "" : " — it goes when you're back online"}.`);
      } catch (e) { setStatus((e as Error).message); }
    },
    onError: (m) => setStatus(m),
  });

  const photo = async (file: File | undefined) => {
    if (!file || !target) return;
    setStatus("Preparing the photo…");
    try {
      await createPhotoCapture(file, target, newCaptureId());
      setStatus(`Photo saved for ${target.notebookTitle} · ${target.sectionTitle}${navigator.onLine ? "" : " — it goes when you're back online"}.`);
    } catch (e) { setStatus((e as Error).message); }
  };

  return (
    <Dialog title="Send to a notebook page" onClose={onClose} onSubmit={onClose}>
      <div className="mt-3 space-y-3 text-sm">
        <p role="status" data-capture-target={target?.sectionId ?? ""} className="rounded-xl bg-slate-50 p-3 text-slate-700">
          {target ? <>Sending to: <span className="font-medium">{target.notebookTitle} · {target.sectionTitle}</span>{target.from !== "picked" ? ` (open on your ${target.from === "ipad" ? "iPad" : "Mac"})` : ""}</> : "No page is open on your iPad or Mac: pick one."}
          {target && <button type="button" className="ml-2 text-brand-700 underline" onClick={() => setPicking(!picking)}>Change</button>}
        </p>
        {picking && (
          <div className="flex flex-wrap gap-2">
            <select className="field w-auto" aria-label="Notebook" value={pickNb} onChange={(e) => setPickNb(e.target.value)}>
              <option value="">Notebook…</option>
              {(notebooks ?? []).map((n) => <option key={n.id} value={n.id}>{n.data.title}</option>)}
            </select>
            <select className="field w-auto" aria-label="Page" disabled={!pickNb} onChange={(e) => void describeTarget(pickNb, e.target.value).then((t) => { if (t) { setTarget(t); setPicking(false); } })} defaultValue="">
              <option value="">Page…</option>
              {(pickSections ?? []).map((s, i) => <option key={s.id} value={s.id}>{s.data.title ?? `Page ${i + 1}`}</option>)}
            </select>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <label className={`btn btn-primary ${target ? "" : "pointer-events-none opacity-50"}`}>
            Take a photo
            <input type="file" accept="image/*" capture="environment" className="sr-only" disabled={!target} onChange={(e) => { void photo(e.target.files?.[0]); e.target.value = ""; }} aria-label="Whiteboard photo" />
          </label>
          {voice.supported && (
            voice.state === "recording"
              ? <button type="button" className="btn btn-secondary" onClick={() => voice.finish()}>Stop and save ({voice.elapsed}s)</button>
              : <button type="button" className="btn btn-secondary" disabled={!target || voice.state === "starting"} onClick={() => { started.current = Date.now(); void voice.start(); }}>Record a voice note</button>
          )}
        </div>
        {status && <p className="text-slate-600" role="status">{status}</p>}
        {!!pending?.length && <p className="text-xs text-slate-500" data-pending-captures={pending.length}>{pending.length} waiting to send.</p>}
      </div>
      <div className="mt-4 flex justify-end"><button type="submit" className="btn btn-secondary">Done</button></div>
    </Dialog>
  );
}

