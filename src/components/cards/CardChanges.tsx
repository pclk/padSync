"use client";

import { useEffect, useMemo, useState } from "react";
import { applyCardChanges, cardTarget, liveCards, parseCardChanges, type CardChange } from "@/lib/cards";
import type { CardEntity } from "@/lib/types";

// The review of out/cards.json from a card chat (ReturnedFiles): each new, changed and removed
// card, ticked by default. Nothing is saved until "Apply".

export function CardChanges({ text }: { text: string }) {
  const [cards, setCards] = useState<Map<string, CardEntity> | null>(null);
  useEffect(() => {
    void liveCards().then((list) => setCards(new Map(list.map((c) => [c.id, c]))));
  }, []);
  if (!cards) return null;
  return <Review text={text} cards={cards} />;
}

function Review({ text, cards }: { text: string; cards: Map<string, CardEntity> }) {
  // Parsed once: applying changes the cards, and a re-parse would show what was applied as gone.
  const [parsed] = useState(() => parseCardChanges(text, cards));
  const [ticked, setTicked] = useState<Set<number>>(() => new Set(parsed.changes.map((_, i) => i)));
  const [applied, setApplied] = useState<string | null>(null);
  const picked = useMemo(() => parsed.changes.filter((_, i) => ticked.has(i)), [parsed, ticked]);
  if (applied) return <p className="text-emerald-700">{applied}</p>;
  return (
    <div className="rounded-lg border border-slate-200 p-2" data-testid="card-changes">
      <div className="mb-1 font-medium text-slate-700">Review card changes</div>
      {parsed.problems.map((p) => (
        <p key={p} className="text-amber-700">{p}</p>
      ))}
      {!parsed.changes.length && <p className="text-slate-500">No card changes.</p>}
      <ul className="space-y-1">
        {parsed.changes.map((c, i) => (
          <li key={i}>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={ticked.has(i)}
                onChange={(e) => {
                  const next = new Set(ticked);
                  if (e.target.checked) next.add(i);
                  else next.delete(i);
                  setTicked(next);
                }}
              />
              <ChangeLine change={c} />
            </label>
          </li>
        ))}
      </ul>
      {parsed.changes.length > 0 && (
        <button
          className="mt-2 rounded-lg bg-blue-600 px-3 py-1 font-medium text-on-accent disabled:opacity-40"
          disabled={!picked.length}
          onClick={async () => {
            const { notebookId, sectionId } = cardTarget();
            const n = await applyCardChanges(picked, notebookId, sectionId);
            setApplied(`Applied ${n} card change${n === 1 ? "" : "s"}.`);
          }}
        >
          Apply {picked.length} change{picked.length === 1 ? "" : "s"}
        </button>
      )}
    </div>
  );
}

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
