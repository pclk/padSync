import { startConceptCards } from "@/lib/concept-cards";
import { TaskModelPicker } from "./TaskModelPicker";
import { useLiveQuery } from "dexie-react-hooks";
import { useState } from "react";
import { Link } from "react-router";
import { db } from "@/lib/db";
import { STUDY_PHASES, addQuestion, closeItem, conceptOf, courseOf, emptyStudy, getStudy, phaseOf, setSatisfied } from "@/lib/study";
import type { NotebookEntity, SectionEntity, StudyData } from "@/lib/types";
import { Icon } from "./Icons";

// The Study tab (docs/developer/11-studying.md): the study record of the concept on screen. Your questions from
// the Survey, the gaps the AI noticed, whether you're satisfied, and what you understood last
// time. The dialogues fill it in; you can tick things off, add a question, or say you're done.

export function useSectionStudy(notebookId: string, current: SectionEntity | null, enabled: boolean) {
  const concept = current ? conceptOf(current) : null;
  const info = useLiveQuery(async () => {
    if (!enabled || !current || !concept) return null;
    const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
    const phase = nb ? phaseOf(nb, current) : null;
    const course = phase ? await courseOf(notebookId) : null;
    if (!phase || !course) return null;
    const row = await getStudy(course.id, concept);
    const label = course.data.course?.concepts?.find((c) => c.id === concept)?.label ?? current.data.title ?? concept;
    return { notebookId, sectionId: current.id, courseId: course.id, concept, label, phase, data: row?.data ?? emptyStudy(concept) };
  }, [enabled, notebookId, current?.id, current?.hlc, concept]);
  return info?.notebookId === notebookId && info.sectionId === current?.id && info.concept === concept ? info : null;
}

export function StudyPanel({ info, visible }: { info: ReturnType<typeof useSectionStudy>; visible: boolean }) {

  if (!visible) return null;
  if (!info)
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/60 p-4 text-sm text-slate-500">
        Study records are kept for the concepts of a course&apos;s Overview and Lesson pages. Talk about a section in the chat (or in dialogue mode) and what you said is recorded here.
      </div>
    );
  return <Record key={info.sectionId} {...info} />;
}

export function StudyStrip({ info }: { info: NonNullable<ReturnType<typeof useSectionStudy>> }) {
  const [expanded, setExpanded] = useState(false);
  const { courseId, concept, phase, data } = info;
  const questions = data.questions.filter((item) => !item.closedAt).length;
  const gaps = data.gaps.filter((item) => !item.closedAt).length;
  return (
    <section className="shrink-0 border-b border-slate-200 bg-slate-50">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 text-xs">
        <button className="flex flex-wrap items-center gap-x-2 text-left" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span aria-hidden="true" className="text-brand-700">{expanded ? "▾" : "▸"}</span>
          <strong className="text-slate-800">{STUDY_PHASES[phase].name}</strong>
          <span className="text-slate-600">{questions} open {questions === 1 ? "question" : "questions"} · {gaps} {gaps === 1 ? "gap" : "gaps"}</span>
        </button>
        <CardAction notebookId={info.notebookId} concept={concept} />
        {(!expanded || phase === "survey") && (
          <label className="ml-auto flex items-center gap-1.5 text-slate-700">
            <input type="checkbox" checked={!!data.satisfied?.user} onChange={(e) => void setSatisfied(courseId, concept, e.target.checked)} />
            I&apos;m satisfied
          </label>
        )}
      </div>
      {expanded && <div className="max-h-[36vh] overflow-y-auto"><Record {...info} /></div>}
    </section>
  );
}

function Record({ notebookId, courseId, concept, label, phase, data }: { notebookId: string; courseId: string; concept: string; label: string; phase: ReturnType<typeof phaseOf> & string; data: StudyData }) {
  const [draft, setDraft] = useState("");
  const [showClosed, setShowClosed] = useState(false);
  const openQ = data.questions.filter((q) => !q.closedAt);
  const openG = data.gaps.filter((g) => !g.closedAt);
  const closed = [...data.questions.filter((q) => q.closedAt), ...data.gaps.filter((g) => g.closedAt)];
  const userSat = !!data.satisfied?.user;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/60" data-testid="study-panel">
      <div className="space-y-3 p-3 pointer-coarse:p-4">
        {/* The model that reads your dialogues into this record. */}
        <div className="flex justify-end">
          <CardAction notebookId={notebookId} concept={concept} />
          <TaskModelPicker task="studyRecord" />
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{STUDY_PHASES[phase].name}</div>
          <div className="mt-0.5 font-semibold text-slate-900">
            <span className="mr-1.5 font-mono text-xs text-slate-400">{concept.startsWith("review-") ? "" : concept}</span>
            {concept.startsWith("review-") ? "The week's review" : label}
          </div>
          {data.reopened && (
            <p className="mt-2 rounded-lg bg-sky-50 px-2.5 py-1.5 text-xs text-sky-800">New material since you studied it: {data.reopened.what}. A short dialogue catches you up.</p>
          )}
          {phase !== "survey" && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-sm text-slate-800">
                <input type="checkbox" checked={userSat} onChange={(e) => void setSatisfied(courseId, concept, e.target.checked)} />
                I&apos;m satisfied with this
              </label>
              {data.satisfied?.ai !== undefined && (
                <span className={`rounded-full px-2 py-0.5 text-xs ${data.satisfied.ai ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                  AI: {data.satisfied.ai ? "you explained it" : "not yet"}
                </span>
              )}
            </div>
          )}
          {userSat && !!openG.length && <p className="mt-1 text-xs text-slate-500">The open gaps stay on the record; they raise this concept&apos;s priority until resolved.</p>}
        </div>

        {data.summary && (
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Where you are</div>
            <p className="mt-1 text-sm leading-relaxed text-slate-700">{data.summary}</p>
            {data.interpretation && <p className="mt-1 text-xs text-slate-500">What clicked: {data.interpretation}</p>}
            {!!data.links?.length && <p className="mt-1 text-xs text-slate-500">You keep connecting it to: {data.links.join(", ")}</p>}
          </div>
        )}

        <Items
          title="Your questions"
          empty={phase === "survey" ? "Ask about the figures and the questions in the chat; what you want to know is kept here until it's answered." : "None open."}
          items={openQ}
          onTick={(id) => void closeItem(courseId, concept, "questions", id, true)}
        >
          <form
            className="mt-2 flex gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void addQuestion(courseId, concept, draft);
              setDraft("");
            }}
          >
            <input className="field min-w-0 flex-1 text-sm" placeholder="Add a question…" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Add a question" />
            <button className="btn btn-secondary btn-sm" disabled={!draft.trim()}>Add</button>
          </form>
        </Items>

        <Items
          title="Open gaps"
          empty={data.conversations.length ? "None: nothing the AI noticed is open." : "Nothing recorded yet."}
          items={openG.map((g) => ({ ...g, text: g.misconception ? `Misconception: ${g.text}` : g.text }))}
          onTick={(id) => void closeItem(courseId, concept, "gaps", id, true)}
          practise={concept.startsWith("review-") ? undefined : (id) => `/sources?course=${encodeURIComponent(courseId)}&tool=practice&concept=${encodeURIComponent(concept)}&gap=${encodeURIComponent(id)}`}
        />

        {!!closed.length && (
          <div className="px-1 text-xs text-slate-500">
            <button className="underline-offset-2 hover:underline" aria-expanded={showClosed} onClick={() => setShowClosed(!showClosed)}>
              {closed.length} answered or resolved {showClosed ? "▾" : "▸"}
            </button>
            {showClosed && (
              <ul className="mt-1 space-y-1">
                {closed.map((x) => (
                  <li key={x.id} className="flex gap-2">
                    <span className="text-emerald-600">✓</span>
                    <span className="min-w-0 flex-1 line-through decoration-slate-300">{x.text}</span>
                    <button className="shrink-0 hover:text-slate-800" onClick={() => void closeItem(courseId, concept, x.id.startsWith("q") ? "questions" : "gaps", x.id, false)}>Reopen</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <p className="px-1 text-xs text-slate-400">
          {data.conversations.length
            ? `${data.conversations.reduce((n, c) => n + c.turns, 0)} turns over ${data.conversations.length} conversation${data.conversations.length === 1 ? "" : "s"} recorded · last ${new Date(Math.max(...data.conversations.map((c) => c.at))).toLocaleString()}`
            : "Conversations are recorded a minute or two after they go quiet (the Mac reads them)."}
        </p>
      </div>
    </div>
  );
}

/** `practise`: where a problem on an item is found or asked for. */
function Items({ title, empty, items, onTick, practise, children }: { title: string; empty: string; items: { id: string; text: string }[]; onTick(id: string): void; practise?(id: string): string; children?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3">
      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
        {title} {!!items.length && <span className="tabular-nums text-slate-400">{items.length}</span>}
      </div>
      {items.length ? (
        <ul className="mt-1.5 space-y-1.5">
          {items.map((x) => (
            <li key={x.id} className="flex items-start gap-2 text-sm text-slate-800">
              <button className="icon-btn mt-0.5 h-5 w-5 shrink-0 rounded border border-slate-300 text-xs text-transparent hover:text-emerald-600" aria-label={`Done: ${x.text}`} onClick={() => onTick(x.id)}>
                <Icon name="check" />
              </button>
              <span className="min-w-0 flex-1">{x.text}</span>
              {practise && <Link className="shrink-0 text-xs font-medium text-brand-700 hover:underline pointer-coarse:py-1" aria-label={`Practise: ${x.text}`} to={practise(x.id)}>Practise</Link>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-slate-500">{empty}</p>
      )}
      {children}
    </div>
  );
}

function CardAction({ notebookId, concept }: { notebookId: string; concept: string }) {
  const [state,setState] = useState("");
  const [busy,setBusy] = useState(false);
  const week = concept.startsWith("review-");
  return <div className="flex flex-wrap items-center gap-2">
    <button className="btn btn-secondary btn-sm" disabled={busy} onClick={async () => {
      setBusy(true);
      try {
        await startConceptCards(notebookId,concept,week ? "check" : "make");
        setState(week ? "Weekly card check queued." : "Card generation queued.");
      } catch(e) { setState(String(e)); } finally { setBusy(false); }
    }}>{week ? "Check this week’s cards" : "Make concept cards"}</button>
    {state && <span role="status" className="text-xs">{state}</span>}
  </div>;
}
