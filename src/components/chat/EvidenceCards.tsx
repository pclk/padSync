"use client";
import { useEffect, useState } from "react";
import { openCitation } from "@/lib/citations";
import { AUTHORITY_TAG, knownEvidence, STATUS_LABEL, verifyCitations, type EvidenceCitation, type EvidenceFinding, type SourceComparison } from "@/lib/evidence-check";

// Under a reply that checked the student's explanation against the course (FT-028): each step with
// its verdict, why, and the course material it rests on — a citation opens beside the chat when its
// source or concept was really in the evidence sent, and says "Unverified reference" when it wasn't.
// And, when sources disagreed (FT-029), the lecturer's convention used and the other one beside it.

const TONE: Record<EvidenceFinding["status"], string> = {
  supported: "bg-emerald-50 text-emerald-800 border-emerald-200",
  unsupported: "bg-amber-50 text-amber-900 border-amber-200",
  missing_assumption: "bg-rose-50 text-rose-800 border-rose-200",
  contradicts_course: "bg-rose-100 text-rose-900 border-rose-300",
};

function Cite({ c }: { c: EvidenceCitation }) {
  if (c.verified === false || !c.anchor) {
    return <span className="text-xs text-slate-500" data-unverified-citation>{c.verified === false ? "Unverified reference: " : ""}{c.label}</span>;
  }
  return <button type="button" className="citation-chip" data-cite-kind={c.anchor.kind} onClick={() => openCitation(c.anchor!, "chat")}>{c.label}</button>;
}

export function EvidenceCheckCard({ findings, notebookId }: { findings: EvidenceFinding[]; notebookId: string }) {
  const [checked, setChecked] = useState<EvidenceFinding[] | null>(null);
  useEffect(() => {
    let live = true;
    void knownEvidence(notebookId).then((known) => live && setChecked(verifyCitations(findings, known)), () => live && setChecked(findings));
    return () => { live = false; };
  }, [findings, notebookId]);
  const list = checked ?? findings;
  const flagged = list.filter((f) => f.status !== "supported").length;
  return (
    <section aria-label="Evidence check" data-evidence-check className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
      <p className="font-medium text-slate-800">Evidence check · {flagged ? `${flagged} step${flagged === 1 ? "" : "s"} flagged` : "every step supported"}</p>
      <ol className="space-y-2">
        {list.map((f, i) => (
          <li key={i} data-evidence-status={f.status} className="space-y-1">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${TONE[f.status]}`}>{STATUS_LABEL[f.status]}</span>
              <span className="font-medium text-slate-900">{f.step}</span>
            </div>
            {f.explanation && <p className="text-slate-700">{f.explanation}</p>}
            {f.citations.length > 0 && <p className="flex flex-wrap items-center gap-1">{f.citations.map((c, k) => <Cite key={k} c={c} />)}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}

export function SourceComparisonCard({ comparison: c }: { comparison: SourceComparison }) {
  const side = (label: string, s: SourceComparison["default"], first: boolean) => (
    <div className={`rounded-lg border p-2 ${first ? "border-brand-200 bg-white" : "border-slate-200 bg-slate-50"}`} data-comparison-side={s.authority}>
      <p className="text-xs font-medium text-slate-500">{label} · {AUTHORITY_TAG[s.authority]}</p>
      <p className="text-slate-800">{s.says}</p>
      {s.citation && <p className="mt-1"><Cite c={s.citation} /></p>}
    </div>
  );
  return (
    <section aria-label="Sources disagree" data-source-comparison className="space-y-2 rounded-xl border border-slate-200 p-3 text-sm">
      <p className="font-medium text-slate-800">Sources disagree: {c.topic}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {side("Used here", c.default, true)}
        {side("Also in your sources", c.alternative, false)}
      </div>
      {c.difference && <p className="text-slate-700"><span className="font-medium">The difference: </span>{c.difference}</p>}
    </section>
  );
}
