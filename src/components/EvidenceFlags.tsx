"use client";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import { setFlagStatus, wordDiff, type EvidenceReviewFlag } from "@/lib/evidence-diff";
import { courseOf } from "@/lib/study";
import type { TextBoxEntity } from "@/lib/types";

/** Asks the editor to open a text box for editing (NotebookEditor listens). */
export const EDIT_TEXTBOX_EVENT = "padsync:edit-textbox";

// Beside a page (FT-030): notes on it that rest on a passage the revised source says differently.
// Your sentence is shown as you wrote it, with the previous and revised passages side by side;
// Edit my note opens it, Mark reviewed clears the flag and changes nothing in the note.

export function EvidenceFlags({ notebookId, sectionId }: { notebookId: string; sectionId: string }) {
  const data = useLiveQuery(async () => {
    const course = await courseOf(notebookId);
    const flags = (course?.data.course?.evidence ?? []).filter((f) => f.status === "open" && f.sectionId === sectionId);
    const notes = new Map<string, string>();
    for (const f of flags) if (f.targetKind === "textbox") notes.set(f.targetId, ((await db.entities.get(f.targetId)) as TextBoxEntity | undefined)?.data.text ?? "");
    return { courseId: course?.id, flags, notes };
  }, [notebookId, sectionId]);
  if (!data?.courseId || !data.flags.length) return null;
  return (
    <div className="space-y-2" data-evidence-flags>
      {data.flags.map((f) => <Flag key={f.id} flag={f} courseId={data.courseId!} noteNow={data.notes.get(f.targetId)} />)}
    </div>
  );
}

function Flag({ flag, courseId, noteNow }: { flag: EvidenceReviewFlag; courseId: string; noteNow?: string }) {
  const diff = wordDiff(flag.oldPassage, flag.newPassage);
  const edited = noteNow !== undefined && !noteNow.includes(flag.affectedClaim);
  return (
    <section className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm" aria-label="Evidence changed" data-evidence-flag={flag.id}>
      <p className="font-medium text-amber-900">Evidence changed <span className="font-normal text-amber-800">· {flag.summary}</span></p>
      <blockquote className="mt-1 border-l-2 border-amber-300 pl-2 text-slate-800" data-affected-claim>{flag.affectedClaim}</blockquote>
      {edited && <p className="mt-1 text-xs text-slate-600">Note edited since the revision.</p>}
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <div data-passage="previous">
          <p className="text-xs font-medium text-slate-500">Previous · {flag.oldCite}</p>
          <p className="text-slate-700">{diff.filter((d) => d.op !== "added").map((d, i) => d.op === "removed" ? <del key={i} className="bg-red-100 text-red-800">{d.text}</del> : <span key={i}>{d.text}</span>)}</p>
        </div>
        <div data-passage="revised">
          <p className="text-xs font-medium text-slate-500">Revised · {flag.newCite}</p>
          <p className="text-slate-700">{diff.filter((d) => d.op !== "removed").map((d, i) => d.op === "added" ? <ins key={i} className="bg-emerald-100 text-emerald-900 no-underline">{d.text}</ins> : <span key={i}>{d.text}</span>)}</p>
        </div>
      </div>
      <div className="mt-2 flex gap-2">
        {flag.targetKind === "textbox" && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.dispatchEvent(new CustomEvent(EDIT_TEXTBOX_EVENT, { detail: { id: flag.targetId } }))}>Edit my note</button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void setFlagStatus(courseId, flag.id, "reviewed")}>Mark reviewed</button>
      </div>
    </section>
  );
}
