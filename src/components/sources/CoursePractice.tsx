"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { savePractice, startPractice, type Difficulty } from "@/lib/inferred-practice";
import { buildMistakeWorksheet, collectCourseMistakes, type MistakeItem } from "@/lib/review-worksheet";
import type { FolderEntity } from "@/lib/types";
import { Dialog } from "../Dialog";

// Practice on the course page: new problems on the difficulties your conversations keep showing
// (FT-019), and a worksheet to redo past mistakes (FT-041).

const pendingKey = (courseId: string) => `padsync.practice.job.${courseId}`;
const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch {} };

export function CoursePractice({ course }: { course: FolderEntity }) {
  const [job, setJob] = useState<string | null>(() => read(pendingKey(course.id)));
  const [status, setStatus] = useState("");
  const [made, setMade] = useState<{ notebookId: string | null; difficulties: Difficulty[]; label: string } | null>(null);
  const [mistakes, setMistakes] = useState<MistakeItem[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());

  // While a practice job runs on the Mac: look every few seconds, and make the notebook when it's done.
  useEffect(() => {
    if (!job) return;
    let live = true;
    const tick = async () => {
      const r = await fetch(`/api/jobs/${encodeURIComponent(job)}`).catch(() => null);
      const d = r?.ok ? await r.json().catch(() => null) : null;
      if (!live || !d?.job || !["done", "error", "cancelled"].includes(d.job.status)) return;
      write(pendingKey(course.id), null);
      setJob(null);
      const file = (d.job.resultFiles as { path: string; text?: string }[] | undefined)?.find((f) => f.path.endsWith("practice.json"));
      if (d.job.status !== "done" || !file?.text) { setStatus(d.job.error || "The Mac couldn't write the practice."); return; }
      const saved = await savePractice(course, file.text);
      setMade({ ...saved, label: saved.notebookId ? "Practice from your questions" : "No recurring difficulty found in your conversations." });
    };
    void tick();
    const t = setInterval(() => void tick(), 4000);
    return () => { live = false; clearInterval(t); };
  }, [job, course]);

  const practise = async () => {
    setStatus("");
    try {
      const id = await startPractice(course.id);
      write(pendingKey(course.id), id);
      setJob(id);
    } catch (e) {
      setStatus((e as Error).message);
    }
  };
  const openWorksheet = async () => {
    const all = await collectCourseMistakes(course.id);
    setMistakes(all);
    setChosen(new Set(all.slice(0, 10).map((m) => m.id)));
  };
  const build = async () => {
    const items = (mistakes ?? []).filter((m) => chosen.has(m.id));
    const notebookId = await buildMistakeWorksheet(course, items);
    setMistakes(null);
    setMade({ notebookId, difficulties: [], label: `Mistake review: ${items.length} to redo` });
  };

  return (
    <section aria-label="Practice" className="space-y-2 rounded-xl border border-slate-200 bg-white p-2.5 text-sm" data-course-practice>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void practise()} disabled={!!job} data-practice-weak-spots>
          {job ? "Writing practice on the Mac…" : "Practice weak spots"}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openWorksheet()} data-build-worksheet>Build review worksheet</button>
      </div>
      {status && <p role="status" className="text-xs text-slate-600">{status}</p>}
      {made && (
        <div role="status" className="space-y-1 text-xs">
          {made.notebookId ? <Link className="font-medium text-brand-700 underline" href={`/notebook?id=${made.notebookId}`}>{made.label}</Link> : <p className="text-slate-600">{made.label}</p>}
          {made.difficulties.map((d, i) => <p key={i} className="text-slate-600">· {d.summary} <span className="text-slate-400">({d.evidence.length} turn{d.evidence.length === 1 ? "" : "s"})</span></p>)}
        </div>
      )}
      {mistakes && (
        <Dialog title="Build a review worksheet" onClose={() => setMistakes(null)} onSubmit={() => void build()} size="max-w-lg">
          {!mistakes.length ? <p className="mt-2 text-sm text-slate-600">No past mistakes yet: make a card from a mistake (lasso it, Make card) and it will be here.</p> : (
            <ul className="mt-2 max-h-80 space-y-1 overflow-y-auto">
              {mistakes.map((m) => (
                <li key={m.id}>
                  <label className="flex items-start gap-2 rounded-lg px-2 py-1 hover:bg-slate-50">
                    <input type="checkbox" className="mt-1" checked={chosen.has(m.id)} onChange={() => setChosen((c) => { const n = new Set(c); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })} />
                    <span><span className="font-medium">{m.title}</span> <span className="text-slate-600">{m.prompt.slice(0, 120)}</span></span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={() => setMistakes(null)} data-autofocus>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={!chosen.size}>Make worksheet ({chosen.size})</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
