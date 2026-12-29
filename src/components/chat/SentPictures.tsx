import { useState } from "react";
import { sentFileUrl } from "@/lib/chat-api";
import type { Turn } from "@/lib/chat-types";
import { Dialog } from "../Dialog";

/** The pictures to look at: the page, the lassoed part and attached photos, not every figure printed on the page. */
export const sentPictures = (files: Turn["attachments"]) => files.filter((f) => f.mime.startsWith("image/") && !f.path.startsWith("assets/"));

/**
 * The pictures a question was sent with, as the AI got them, each opening at the width of the window.
 * A blank or cut-off page shows here at once. The room keeps them for a chat's latest question only.
 */
export function SentPictures({ turn }: { turn: Pick<Turn, "jobId" | "attachments"> }) {
  const [gone, setGone] = useState<string[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const pictures = sentPictures(turn.attachments).filter((f) => !gone.includes(f.path));
  if (!pictures.length) return null;
  return (
    <div className="flex max-w-[85%] flex-wrap justify-end gap-2" data-sent-pictures>
      {pictures.map((f) => (
        <button key={f.path} type="button" title="See what the AI got" aria-label={`Open the picture sent: ${f.path}`} onClick={() => setOpen(f.path)}
          className="overflow-hidden rounded-lg border border-slate-200 bg-white hover:border-slate-300">
          <img src={sentFileUrl(turn.jobId, f.path)} alt="" className="block h-20 w-28 object-cover object-top" onError={() => setGone((g) => [...g, f.path])} />
        </button>
      ))}
      {open && (
        <Dialog title="Sent with your question" size="max-w-5xl" onClose={() => setOpen(null)} onSubmit={() => setOpen(null)}>
          <div className="mt-3 max-h-[75vh] overflow-auto rounded-lg border border-slate-200 bg-white" tabIndex={0} aria-label="The picture, scrollable">
            <img src={sentFileUrl(turn.jobId, open)} alt={`The picture sent: ${open}`} className="mx-auto block h-auto max-w-full" />
          </div>
          <div className="mt-3 flex justify-end">
            <button className="btn btn-primary" data-autofocus>Done</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
