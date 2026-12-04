"use client";
import { nanoid } from "nanoid";
import { useMemo, useState } from "react";
import { openNotebookNative } from "@/lib/native";
import { readRevisedPdf, storeRevisedPdf, type RevisedPdf } from "@/lib/pdf-revise";
import { pairQuestionSolutions, scratchpadSections, splitProblemSheet, splitSolutions, type ScratchpadDraft } from "@/lib/problem-sheet";
import { createNotebook } from "@/lib/store";
import { Dialog } from "./Dialog";

/**
 * A tutorial or problem sheet as a writable scratchpad (FT-035): the question PDF and, optionally,
 * its solution PDF are read here; each question is shown with the solution it was paired to, which
 * can be changed or cleared before anything is saved. Each becomes a page to write on, its solution
 * kept behind Reveal.
 */
export function ProblemSheetImport({ folderId, local, onClose, onOpen }: { folderId?: string; local: boolean; onClose(): void; onOpen(id: string): void }) {
  const [sheet, setSheet] = useState<RevisedPdf | null>(null);
  const [answers, setAnswers] = useState<RevisedPdf | null>(null);
  const [splitParts, setSplitParts] = useState(false);
  const [chosen, setChosen] = useState<Record<string, number | null>>({});
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const questions = useMemo(() => (sheet ? splitProblemSheet(sheet.pages, { splitParts }) : []), [sheet, splitParts]);
  const pieces = useMemo(() => (answers ? splitSolutions(questions, answers.pages) : []), [answers, questions]);
  const auto = useMemo(() => (answers ? pairQuestionSolutions(questions, answers.pages) : questions.map((q): ScratchpadDraft => ({ ...q, confidence: 0, matchedBy: "none" }))), [answers, questions]);
  // The pairing as shown: the automatic one, with any changes made here.
  const drafts = auto.map((d): ScratchpadDraft => {
    if (!(d.label in chosen)) return d;
    const i = chosen[d.label];
    return i === null ? { ...d, solution: undefined, solutionIndex: undefined, matchedBy: "none", confidence: 0 } : { ...d, solution: pieces[i]?.prompt, solutionIndex: i, matchedBy: "label", confidence: 1 };
  });

  const read = async (file: File | undefined, which: "sheet" | "answers") => {
    if (!file) return;
    setStatus("Reading the PDF…");
    try {
      const r = await readRevisedPdf(file);
      if (!r.pages.some((p) => p.text.trim())) throw new Error("That PDF has no text to split (a scan?). Import it as an ordinary PDF instead.");
      if (which === "sheet") setSheet(r); else setAnswers(r);
      setChosen({});
      setStatus("");
    } catch (e) { setStatus((e as Error).message); }
  };

  const save = async () => {
    if (!sheet || !drafts.length) return;
    setBusy(true);
    setStatus("Saving the scratchpad…");
    try {
      const id = nanoid();
      const attachmentId = await storeRevisedPdf(sheet, id, { local }).catch(() => storeRevisedPdf(sheet, id, { local: true }));
      const title = sheet.file.name.replace(/\.pdf$/i, "");
      await createNotebook(title, scratchpadSections(drafts, { attachmentId, name: sheet.file.name }), `Problem sheet · ${drafts.length} questions`, undefined, id, folderId);
      onClose();
      if (!openNotebookNative(id)) onOpen(id);
    } catch (e) {
      setStatus((e as Error).message);
      setBusy(false);
    }
  };

  const unpaired = drafts.filter((d) => d.solution === undefined).length;
  return (
    <Dialog title="Import a problem sheet" size="max-w-2xl" onClose={onClose} onSubmit={() => void save()}>
      <p className="mt-2 text-sm text-slate-600">Each question becomes a page with room to work. Its solution stays hidden until you reveal it.</p>
      <div className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-slate-700">Question sheet (PDF)</span>
          <input type="file" accept="application/pdf,.pdf" disabled={busy} aria-label="Question sheet PDF" onChange={(e) => void read(e.target.files?.[0], "sheet")} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium text-slate-700">Solutions (PDF, optional)</span>
          <input type="file" accept="application/pdf,.pdf" disabled={busy || !sheet} aria-label="Solutions PDF" onChange={(e) => void read(e.target.files?.[0], "answers")} />
        </label>
      </div>
      <label className="mt-3 flex items-center gap-2 text-sm text-slate-700">
        <input type="checkbox" checked={splitParts} disabled={busy} onChange={(e) => { setSplitParts(e.target.checked); setChosen({}); }} />
        Give (a), (b)… pages of their own <span className="text-xs text-slate-500">(each keeps the question&apos;s opening)</span>
      </label>

      {!!drafts.length && (
        <div className="mt-4">
          <p className="text-sm text-slate-600" data-sheet-summary>
            {drafts.length} question{drafts.length === 1 ? "" : "s"}{answers ? ` · ${drafts.length - unpaired} paired${unpaired ? `, ${unpaired} without a solution` : ""}` : " · no solutions added"}
          </p>
          <ul className="mt-2 max-h-80 divide-y divide-slate-100 overflow-auto rounded-xl border border-slate-200" aria-label="Questions and their solutions">
            {drafts.map((d) => (
              <li key={d.label} className="grid gap-2 p-2.5 text-sm sm:grid-cols-[3rem_1fr_14rem]" data-pair={d.label} data-matched-by={d.matchedBy}>
                <span className="font-semibold text-slate-800">Q{d.label}</span>
                <span className="line-clamp-2 text-slate-700">{d.prompt}</span>
                {answers ? (
                  <select className="field text-xs" aria-label={`Solution for Q${d.label}`} disabled={busy} value={d.solutionIndex ?? ""}
                    onChange={(e) => setChosen({ ...chosen, [d.label]: e.target.value === "" ? null : Number(e.target.value) })}>
                    <option value="">No solution</option>
                    {pieces.map((p, i) => <option key={i} value={i}>{`${p.label} · ${p.prompt.slice(0, 40)}`}</option>)}
                  </select>
                ) : <span className="text-xs text-slate-500">No solution</span>}
                {d.matchedBy === "wording" && <span className="text-xs text-amber-700 sm:col-start-3">Matched by wording ({Math.round(d.confidence * 100)}%): check it</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {sheet && !drafts.length && <p className="mt-4 text-sm text-amber-700">No numbered questions were found (Q1, Question 2, 3.). Import it as an ordinary PDF instead.</p>}
      {status && <p role="status" className="mt-3 text-sm text-slate-600">{status}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !drafts.length}>Create scratchpad</button>
      </div>
    </Dialog>
  );
}
