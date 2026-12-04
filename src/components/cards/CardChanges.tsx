"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { applyCardChanges, applyCardProposals, cardTarget, liveCards, parseCardChanges, readProposalReceipt, type CardChange } from "@/lib/cards";
import type { CardData, CardEntity } from "@/lib/types";
import { Dialog } from "../Dialog";
import { CardText, ClozeText } from "./CardFace";
import { promptSnippet, RemoteStatus, useCardDisplay } from "./CardRemote";

// The review of out/cards.json from a card chat (ReturnedFiles): each new, changed and removed
// card, ticked by default. Nothing is saved until "Apply". "Review proposals" goes through them one
// at a time, large, with ← → (or swipes on the phone remote) to keep or drop each.

/**
 * `jobId`: the job that returned the file. What was applied from it is remembered on this device
 * (lib/cards.ts applyCardProposals), so hiding and showing the files again, or reloading, never
 * applies a proposal twice. Without one, nothing is remembered.
 */
export function CardChanges({ text, jobId }: { text: string; jobId?: string }) {
  const [loaded, setLoaded] = useState<{ cards: Map<string, CardEntity>; done: Set<number> } | null>(null);
  useEffect(() => {
    void Promise.all([liveCards(), jobId ? readProposalReceipt(jobId) : {}]).then(([list, receipt]) =>
      setLoaded({ cards: new Map(list.map((c) => [c.id, c])), done: new Set(Object.keys(receipt).map(Number)) }));
  }, [jobId]);
  if (!loaded) return null;
  return <Review text={text} cards={loaded.cards} jobId={jobId} done={loaded.done} />;
}

function Review({ text, cards, jobId, done }: { text: string; cards: Map<string, CardEntity>; jobId?: string; done: Set<number> }) {
  // Parsed once: applying changes the cards, and a re-parse would show what was applied as gone.
  const [parsed] = useState(() => parseCardChanges(text, cards));
  const [ticked, setTicked] = useState<Set<number>>(() => new Set(parsed.changes.map((_, i) => i).filter((i) => !done.has(i))));
  const [applied, setApplied] = useState<string | null>(() =>
    parsed.changes.length && parsed.changes.every((_, i) => done.has(i)) ? "These card changes were applied." : null);
  const pickedIndices = useMemo(() => parsed.changes.map((_, i) => i).filter((i) => ticked.has(i) && !done.has(i)), [parsed, ticked, done]);
  const picked = useMemo(() => pickedIndices.map((i) => parsed.changes[i]), [parsed, pickedIndices]);
  // One proposal at a time, large (and driven by the phone remote): the change at `index`, or the
  // summary after the last one; null when closed.
  const [index, setIndex] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const writing = useRef(false);
  const total = parsed.changes.length;
  const change = index === null ? undefined : parsed.changes[index];
  const apply = async () => {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError("");
    try {
      const { notebookId, sectionId } = cardTarget();
      const n = jobId
        ? await applyCardProposals(jobId, pickedIndices.map((index) => ({ index, change: parsed.changes[index] })), notebookId, sectionId)
        : await applyCardChanges(picked, notebookId, sectionId);
      setIndex(null);
      setApplied(`Applied ${n} card change${n === 1 ? "" : "s"}.`);
    } catch (err) {
      setError(`Couldn't save the cards: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };
  const decide = (approve: boolean) => {
    if (index === null || !change) return;
    const next = new Set(ticked);
    if (approve) next.add(index);
    else next.delete(index);
    setTicked(next);
    setIndex(index + 1);
  };
  const back = () => setIndex((i) => (i ? i - 1 : i));
  const finish = () => {
    if (picked.length) void apply();
    else { setIndex(null); setApplied("No card changes approved."); }
  };
  const finishLabel = picked.length ? `Apply ${picked.length} approved` : "Finish review";
  const kind = change && KIND[change.kind];
  useCardDisplay(
    index === null || applied || saving ? null
    : change && kind ? {
      stage: "proposal",
      title: `Proposal ${index + 1} of ${total}`,
      badge: { text: kind.title, tone: kind.tone },
      snippet: promptSnippet({ type: change.data.type ?? change.before?.type ?? "basic", front: change.data.front ?? change.before?.front ?? "" }, null),
      labels: { left: kind.left, right: kind.right, ...(index > 0 ? { undo: "Back" } : {}) },
      tones: change.kind === "delete" ? { left: "good", right: "bad" } : undefined,
    }
    : { stage: "finish", title: "Review complete", snippet: `${picked.length} of ${total} approved.`, labels: { tap: finishLabel, undo: "Back" } },
    String(index),
    (action) => {
      if (action === "tap") finish();
      else if (action === "undo") back();
      else decide(action === "right");
    },
  );
  useEffect(() => {
    if (index === null) return;
    const key = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || (e.target instanceof HTMLElement && e.target.matches("input, textarea, select"))) return;
      if (e.key === "ArrowRight" && change) decide(true);
      else if (e.key === "ArrowLeft" && change) decide(false);
      else if ((e.key === "z" || e.key === "Backspace") && index > 0) back();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  if (applied) return <p className="text-emerald-700">{applied}</p>;
  return (
    <div className="rounded-lg border border-slate-200 p-2" data-testid="card-changes">
      {parsed.problems.map((p) => (
        <p key={p} className="text-amber-700">{p}</p>
      ))}
      {!total && <p className="text-slate-500">No card changes.</p>}
      {total > 0 && <button className="btn btn-secondary my-2" onClick={() => setIndex(0)}>Review proposals</button>}
      {index !== null && (
        <Dialog
          size="max-w-5xl max-h-[92dvh] overflow-y-auto sm:p-8"
          title={change && kind ? `${kind.title} · ${index + 1} of ${total}` : "Review complete"}
          onClose={() => setIndex(null)}
          onSubmit={() => (change ? decide(true) : finish())}
        >
          <div className="mt-1"><RemoteStatus /></div>
          {change ? <Proposal key={index} change={change} /> : (
            <p className="my-8 text-xl text-slate-700">{picked.length} of {total} approved.</p>
          )}
          <div className="mt-6 flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-ghost" disabled={!index} onClick={back}>Back <kbd className="opacity-60">Z</kbd></button>
            <button type="button" className="btn btn-ghost" onClick={() => setIndex(null)}>Close <kbd className="opacity-60">Esc</kbd></button>
            <span className="flex-1" />
            {change && kind && (
              <button type="button" className="btn btn-secondary" onClick={() => decide(false)}>{kind.left} <kbd className="opacity-60">←</kbd></button>
            )}
            {/* One submit button throughout, so it keeps the focus and Enter: approve, then apply. */}
            <button type="submit" data-autofocus disabled={saving} className={`btn ${change?.kind === "delete" ? "btn-danger" : "btn-primary"}`}>
              {change && kind ? <>{kind.right} <kbd className="opacity-60">→</kbd></> : saving ? "Saving…" : finishLabel}
            </button>
          </div>
          {error && <p role="alert" className="mt-3 text-sm text-rose-700">{error}</p>}
        </Dialog>
      )}
      {error && index === null && <p role="alert" className="text-sm text-rose-700">{error}</p>}
      <ul className="space-y-1">
        {parsed.changes.map((c, i) => (
          <li key={i}>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                disabled={done.has(i)}
                checked={!done.has(i) && ticked.has(i)}
                onChange={(e) => {
                  const next = new Set(ticked);
                  if (e.target.checked) next.add(i);
                  else next.delete(i);
                  setTicked(next);
                }}
              />
              <ChangeLine change={c} />
              {done.has(i) && <span className="ml-1 shrink-0 rounded bg-emerald-50 px-1.5 text-xs text-emerald-700">Applied</span>}
            </label>
          </li>
        ))}
      </ul>
      {total > 0 && (
        <button
          className="mt-2 rounded-lg bg-blue-600 px-3 py-1 font-medium text-on-accent disabled:opacity-40"
          disabled={!picked.length || saving}
          onClick={() => void apply()}
        >
          Apply {picked.length} change{picked.length === 1 ? "" : "s"}
        </button>
      )}
    </div>
  );
}

/** What each kind of proposal asks, in words that say what approving does. */
const KIND = {
  add: { title: "New card", left: "Skip", right: "Add", tone: "good" },
  update: { title: "Edit", left: "Keep old", right: "Use edit", tone: "info" },
  delete: { title: "Remove", left: "Keep card", right: "Remove", tone: "bad" },
} as const;

/** One proposal as it will be: a removal struck through, an edit with what each side was before. */
function Proposal({ change }: { change: CardChange }) {
  const before: Partial<CardData> = change.before ?? {};
  const after: Partial<CardData> = { ...before, ...change.data };
  const cloze = after.type === "cloze";
  const edited = (k: keyof CardData) => change.kind === "update" && k in change.data && JSON.stringify(change.data[k]) !== JSON.stringify(before[k]);
  const text = (t: string) => (cloze ? <ClozeText text={t} n={null} revealed /> : <CardText text={t} />);
  const side = (k: "front" | "back", label: string) => (
    <section>
      <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
        {label}
        {edited(k) && <span className="rounded bg-sky-50 px-1.5 normal-case tracking-normal text-sky-700">changed</span>}
      </h3>
      <div className={change.kind === "delete" ? "line-through decoration-rose-400 opacity-60" : ""}>
        {after[k]?.trim() ? (k === "front" ? text(after[k]) : <CardText text={after[k]} />) : <p className="text-slate-400">(empty)</p>}
      </div>
      {edited(k) && (
        <div className="card-was mt-2 rounded-lg bg-slate-50 p-3 text-slate-500">
          <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Before</p>
          <div className="line-through decoration-slate-300">{k === "front" && before.type === "cloze" ? <ClozeText text={before[k] ?? ""} n={null} revealed /> : <CardText text={before[k] || "(empty)"} />}</div>
        </div>
      )}
    </section>
  );
  const others = (["type", "concept", "tags", "why", "source"] as const).filter(edited);
  return (
    <div className="card-stage mt-4 space-y-6">
      {change.kind === "delete" && (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm font-medium text-rose-800">The chat proposes removing this card. <b>Remove</b> deletes it; <b>Keep card</b> leaves it as it is.</p>
      )}
      {change.kind === "update" && (
        <p className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-700">The chat proposes changing this card&rsquo;s {Object.keys(change.data).join(", ")}. <b>Use edit</b> saves the new version; <b>Keep old</b> leaves it as it is.</p>
      )}
      {side("front", cloze ? "Text" : "Front")}
      {(!cloze || !!after.back?.trim()) && side("back", cloze ? "Extra" : "Back")}
      {others.length > 0 && (
        <ul className="space-y-1 text-sm text-slate-600">
          {others.map((k) => (
            <li key={k}><b className="font-medium">{k}</b>: <span className="text-slate-400 line-through">{show(before[k]) || "(none)"}</span> → {show(after[k]) || "(none)"}</li>
          ))}
        </ul>
      )}
      {change.kind === "add" && after.why && (
        <div className="card-was rounded-lg bg-slate-50 p-3 text-sm text-slate-700"><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Why this card</p><CardText text={after.why} /></div>
      )}
    </div>
  );
}
const show = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : typeof v === "object" && v && "quote" in v ? String((v as { quote: string }).quote) : String(v));

const TAG: Record<CardChange["kind"], [string, string]> = {
  add: ["new", "bg-emerald-50 text-emerald-700"],
  update: ["changed", "bg-sky-50 text-sky-700"],
  delete: ["removed", "bg-rose-50 text-rose-700"],
};

function ChangeLine({ change: c }: { change: CardChange }) {
  const [label, tone] = TAG[c.kind];
  const front = (c.data.front ?? c.before?.front ?? "").replace(/\s+/g, " ").trim();
  const fields = c.kind === "update" ? Object.keys(c.data).join(", ") : "";
  return (
    <span className="min-w-0">
      <span className={`rounded px-1 ${tone}`}>{label}</span>{" "}
      <span className="text-slate-700">{front.length > 90 ? front.slice(0, 89) + "…" : front || "(no front)"}</span>
      {fields && <span className="text-slate-500"> · {fields}</span>}
      {c.kind !== "delete" && c.data.back !== undefined && (
        <span className="block text-slate-500">→ {c.data.back.length > 90 ? c.data.back.slice(0, 89) + "…" : c.data.back}</span>
      )}
    </span>
  );
}
