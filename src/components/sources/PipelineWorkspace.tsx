import { defaultWorkflow } from "../../../bridge/course-workflow";
import { useSourceSelection } from "./SourceInspection";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Link } from "react-router";
import { db } from "@/lib/db";
import {
  cancelCourseJob,
  courseKeys,
  defaultPolicy,
  startPipeline,
  useCourseJobs,
  useReviewQueue,
  useCourseValue,
  type RunRecord,
} from "@/lib/course-jobs";
import { firstCitation, readingPreview, type ReadingPreview } from "@/lib/pipeline-preview";
import { renderMarkdown } from "@/lib/markdown";
import { pipelineProgress, progressLines, type PipelineProgress } from "@/lib/pipeline-progress";
import { courseNotebooks } from "@/lib/sources";
import { useLecternHost } from "@/lib/lectern";
import { parseHtmlPage } from "@/lib/html-page";
import { getPipelineJob, parseResult } from "@/lib/pipeline";
import {
  changeControls,
  commandGuide,
  pageRevision,
  pipelineCommand,
  initialControls,
  readWorkspace,
  stageUsage,
  workspaceURL,
  type Controls,
  type Snapshot,
} from "@/lib/pipeline-workspace";
import { sourcesBundle } from "@/lib/source-files";
import { CourseTool } from "../CourseTool";
import { inMacApp } from "@/lib/mac-app";
import { RunRecovery } from "./RunRecovery";
import { liveModels, processingCatalog } from "@/lib/mac-processing";
import type { FolderEntity, SectionEntity, SourceEntity } from "@/lib/types";
import { HtmlColumn, htmlPx } from "../SectionContent";
import { ChatPanel } from "../chat/ChatPanel";
import { RefreshPreview } from "./RefreshPreview";
import { PipelineRun, useRunSteps } from "./PipelineRun";
import { SourcePreview, type PreviewText } from "./SourcePreview";
import "./workspace.css";

type Props = {
  course: FolderEntity;
  sources: SourceEntity[];
  fileId: string;
  setFile(id: string): void;
  fileSelection: number;
  follow(id: string): void;
  right: boolean;
  toggleRight(open: boolean): void;
  tab: string;
  setTab(tab: string): void;
  processing(): void;
  picked: string[];
  onPicked(): void;
  studyPanel: React.ReactNode;
  orphansPanel: React.ReactNode;
  orphanCount: number;
};
const keyOf = (week: number, kind: string) => week + "/" + kind;

export function PipelineWorkspace(props: Props) {
  const { course } = props;
  const selection = useSourceSelection(course,props.sources,props.picked);
  const [workflow] = useCourseValue(courseKeys(course.id).workflow, defaultWorkflow);
  const [pendingPlan] = useCourseValue(courseKeys(course.id).readingPlan, null);
  const assisted = workflow.mode === "assisted";
  const allJobs = useCourseJobs(course.id);
  const jobs = allJobs.filter((j) => j.kind !== "scan");
  const [local] = useCourseValue<RunRecord[]>(courseKeys(course.id).runs, []);
  const [remote, setRemote] = useState<(RunRecord & { status: string; output: string })[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const r = await fetch("/api/jobs?notebookId=" + encodeURIComponent(course.id), { signal: controller.signal });
        if (!r.ok) return;
        const list = (await r.json()).jobs as {
          kind: string;
          id: string;
          question: string;
          createdAt: string;
          status: string;
          output: string;
        }[];
        setRemote(
          list
            .filter((j) => j.kind === "pipeline")
            .map((j) => ({
              jobId: j.id,
              at: Date.parse(j.createdAt),
              status: j.status,
              output: j.output,
              kind: j.question.startsWith("Plan source reading") ? "plan" : j.question.startsWith("Assign source weeks") ? "assign" : j.question.startsWith("Propose") ? "concepts" : j.question.startsWith("Process") ? "process" : "pages",
            })),
        );
      } catch {
        /* Local history remains available offline. */
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 15000);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [course.id]);
  const other = remote.filter((r) => !local.some((l) => l.jobId === r.jobId));
  const runs = [...local, ...other].sort((a, b) => b.at - a.at);
  const active = other.filter((r) => ["running", "queued"].includes(r.status));

  const queue = useReviewQueue(course.id);
  const [reviewOpen, openReview] = useState(false);
  const [chosen, choose] = useState("");
  const run = runs.find((r) => r.jobId === chosen) ?? runs.find((r) => r.jobId === jobs[0]?.id) ?? active[0] ?? runs[0];
  const job = jobs.find((j) => j.id === run?.jobId);
  const observed = active.find((r) => r.jobId === run?.jobId);
  const [error, fail] = useState("");
  return (
    <section className="pipeline-workspace" aria-label="Pipeline">
      <header>
        <strong>{course.data.course?.code} / Pipeline</strong>
        {queue.first && <button onClick={() => openReview(true)}>Review changes ({queue.count})</button>}
        {reviewOpen && queue.first && (
          <RefreshPreview
            key={queue.first.jobId}
            courseId={course.id}
            pending={queue.first}
            onClose={() => openReview(false)}
            onApplied={() => {
              openReview(false);
              void queue.remove().catch((e) => fail(e.message));
            }}
          />
        )}
        <select aria-label="Run history" value={chosen} onChange={(e) => choose(e.target.value)}>
          <option value="">Follow latest run</option>
          {runs.map((r) => (
            <option key={r.jobId} value={r.jobId}>
              {r.kind} · {new Date(r.at).toLocaleString()}
            </option>
          ))}
        </select>
        {observed && <span>Started on another device</span>}
        {!allJobs.length && !active.length && !queue.first && !props.right && (
          course.data.course?.concepts?.length ? (
            <><button onClick={props.processing}>{selection.label} · {selection.files.length} {selection.files.length === 1 ? "file" : "files"}…</button>
            {pendingPlan ? <button onClick={props.processing}>Review source plan</button> : <button
              disabled={!selection.files.length}
              onClick={() => {
                const only = props.picked;
                void startPipeline(course, "process", only.length ? { only, reusePending: true } : {})
                  .then(() => { choose(""); if (only.length) props.onPicked(); if (assisted) props.processing(); })
                  .catch((e) => fail(e.message));
              }}
            >
              {assisted ? "Plan update" : props.picked.length ? "Process " + selection.files.length + " ticked" : "Process pending files"}
            </button>}</>
          ) : <button onClick={props.processing}>Set up concepts</button>
        )}
        {job && <button onClick={() => void cancelCourseJob(job.id).catch((e) => fail(e.message))}>Cancel run</button>}
      </header>
      {error && <p role="alert">{error}</p>}
      <Run
        key={run?.jobId ?? "empty"}
        {...props}
        run={run}
        live={!!job || !!observed}
        queued={!!job ? job.status !== "running" : observed?.status === "queued"}
        output={job?.output ?? observed?.output}
      />
    </section>
  );
}

function Run({ course, sources, run, live, queued, output, ...board }: Props & { run?: RunRecord; live: boolean; queued: boolean; output?: string }) {
  const [models, setModels] = useState<ReturnType<typeof liveModels>>([]);
  const [recovery, setRecovery] = useState<Awaited<ReturnType<typeof readWorkspace>>["recovery"]>();
  const [snapshot, setProgress] = useState<PipelineProgress>();
  const [editingRoute, editRoute] = useState(false);
  useEffect(() => {
    let active = true;
    void processingCatalog()
      .then((c) => {
        if (!active) return;
        setModels(liveModels(c));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const id = run?.jobId;
  const [host] = useLecternHost(true);
  const books = useLiveQuery(() => courseNotebooks(course.id), [course.id]);
  const [schedule, scheduleAt] = useCourseValue(courseKeys(course.id).schedule, "");
  const [policy, configure] = useCourseValue(courseKeys(course.id).policy, defaultPolicy);
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof readWorkspace>>["usage"]>();
  const tokens = run?.tokenUsage ?? usage;
  const stages = stageUsage(tokens);
  const [manual, setManual] = useCourseValue(courseKeys(course.id).manual, false);
  const [snapshots, setSnapshots] = useState<Record<string, Snapshot>>({});
  const [control, setControl] = useState(initialControls);
  const ceiling = control.maxTokens ?? usage?.maxTokens ?? 0;
  const spent = tokens ? tokens.input + tokens.output : 0;
  const [grouping, groupBy] = useState("Week");
  const [pick, setPick] = useState("");
  const [publishedId, publishFocus] = useState("");
  const select = (value: string) => {
    setPick(value);
    publishFocus("");
  };
  const published = useLiveQuery(async () => {
    if (!publishedId) return;
    const nb = books?.find((b) => b.id === publishedId);
    const match = nb?.data.doc?.match(/\/w(\d+)\/(overview|reference|custom-[a-z0-9-]+)$/);
    if (!nb || !match) return;
    const rows = ((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[])
      .filter((s) => !s.deleted && !s.data.orphaned && s.data.html?.concept)
      .sort((a, b) => a.data.order - b.data.order);
    return { id: nb.id, week: Number(match[1]), kind: match[2] as Snapshot["page"]["kind"], rows, nb };
  }, [publishedId, books]);
  const { tab, setTab, right, toggleRight, fileId, setFile, fileSelection, follow: followFile } = board;
  const [location, jump] = useState<{ page?: number; seconds?: number }>();
  const preview = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<PreviewText>(null);
  const [error, fail] = useState("");
  const [artifact, inspect] = useState("");
  const [revision, review] = useState<{
    jobId: string;
    result: ReturnType<typeof pageRevision>;
  } | null>(null);
  const [edit, editText] = useState<{
    concept: string;
    body: string;
    page: string;
  } | null>(null);
  const [brief, describe] = useState("");
  const [note, instruct] = useState("");
  const [concept, target] = useState("");
  const [left, toggleLeft] = useState(false);
  const [compare, setCompare] = useState(false);
  const [original, toggleOriginal] = useState(true);
  const { steps } = useRunSteps(id ?? null, live);
  const code = course.data.course!.code;
  const [last, setLast] = useState("");
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>,
      since = 0;
    const poll = async () => {
      try {
        const delta = await readWorkspace(id, since, controller.signal);
        if (controller.signal.aborted) return;
        since = delta.since;
        setProgress(delta.progress);
        if (delta.usage) setUsage(delta.usage);
        if (delta.recovery) setRecovery(delta.recovery);
        if (delta.control) setControl(delta.control);
        if (!live) {
          const result = parseResult(await getPipelineJob(id));
          for (const page of result?.pages ?? [])
            if (!delta.snapshots.some((s) => s.page.doc === page.doc && s.state === "ready"))
              delta.snapshots.push({
                page,
                state: "ready",
                warnings: result?.warnings ?? [],
              });
        }
        if (controller.signal.aborted) return;
        if (delta.snapshots.length) {
          const changes = Object.fromEntries(delta.snapshots.map((s) => [keyOf(s.page.week, s.page.kind), s]));
          setSnapshots((old) => ({ ...old, ...changes }));
          const newest = delta.snapshots.at(-1)!.page;
          setLast(keyOf(newest.week, newest.kind));
        }
      } catch (e) {
        if (!controller.signal.aborted) fail((e as Error).message);
      }
      if (live && !controller.signal.aborted) timer = setTimeout(poll, 2500);
    };
    void poll();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [id, live]);

  const weeks = [
    ...new Set([
      ...(course.data.course?.concepts ?? []).flatMap((c) => (c.week == null ? [] : [c.week])),
      ...Object.values(snapshots).map((s) => s.page.week),
    ]),
  ].sort((a, b) => a - b);
  const navigation = useMemo(() => {
    const entries = Object.entries(snapshots);
    const index = new Map<string, string[]>();
    const grouped = (name: string, k: string) => index.set(name, [...(index.get(name) ?? []), k]);
    if (grouping === "Concept") {
      for (const c of course.data.course?.concepts ?? []) {
        for (const [k, s] of entries) if (s.page.html.includes(`data-concept="${c.id}"`)) grouped(c.id + " · " + c.label, k);
      }
    } else if (grouping === "Source") {
      const files = new Map(sources.map((s) => [s.id, s.data.path]));
      for (const [k, s] of entries) {
        const ids = new Set([...s.page.html.matchAll(/data-source="([^"]+)"/g)].map((m) => m[1]));
        for (const id of ids) grouped(files.get(id) ?? id, k);
      }
    } else if (grouping === "Run order" || grouping === "Attention") {
      for (const [k, s] of entries) {
        if (grouping === "Attention" && !s.warnings.length && control.reviews?.[s.page.doc] !== "hold") continue;
        grouped("Week " + s.page.week, k);
      }
    }
    return [...index];
  }, [grouping, course, snapshots, sources, control.reviews]);
  const kinds = (n: number) => [
    "overview",
    "reference",
    ...Object.values(snapshots)
      .filter((s) => s.page.week === n && s.page.kind.startsWith("custom-"))
      .map((s) => s.page.kind),
  ];
  const stored = publishedId && published?.id === publishedId ? published : undefined;
  const key = stored ? keyOf(stored.week, stored.kind) : pick || last || keyOf(weeks[0], "reference");
  const week = Number(key.split("/")[0]);
  const savedPage = useMemo<Snapshot | undefined>(
    () =>
      stored
        ? {
            state: "ready",
            warnings: [],
            page: {
              doc: stored.nb.data.doc!,
              week: stored.week,
              kind: stored.kind,
              title: stored.nb.data.title,
              html: stored.rows.map((s) => s.data.html!.body).join(""),
              solutions: {},
              tools: Object.fromEntries(
                stored.rows.filter((s) => s.data.html!.tool).map((s) => [s.data.html!.concept!, s.data.html!.tool!]),
              ),
            },
          }
        : undefined,
    [stored],
  );
  const active = steps.filter((s) => s.status === "running");
  const progress = live && (!queued || snapshot) ? snapshot ?? pipelineProgress(output ?? "", control, recovery,
    active.filter(s => !s.id.includes("t")).reverse()) : undefined;
  const early = !publishedId && !pick && snapshots[key]?.page.provisional && progress?.stage === "sources"
    ? snapshots[key].page : undefined;
  const current = publishedId ? savedPage : early ? undefined : snapshots[key];
  const page = current?.page;
  const book = books?.find((b) => b.data.doc === page?.doc && !!page);
  const sections = useMemo(() => {
    try {
      if (stored) return { sections: stored.rows.map((s) => s.data) };
      return page ? parseHtmlPage(page.html, page.title) : null;
    } catch (e) {
      return (e as Error).message;
    }
  }, [page, stored]);
  const cited = useMemo(() => firstCitation(page?.html), [page?.html]);
  const reading = !page && !pick && !publishedId ? readingPreview(progress, steps) : undefined;
  const matches = reading ? sources.filter(s => reading.sourceId ? s.id === reading.sourceId : s.data.name === reading.file || s.data.path === reading.file) : [];
  const file = sources.find(s => s.id === (fileId || cited?.id || (matches.length === 1 ? matches[0].id : "")))
    ?? (fileId || live ? undefined : sources[0]);
  const autoLocation = useMemo(() => ({ page: reading?.page ?? cited?.page, seconds: cited?.seconds }),
    [reading?.page, cited?.page, cited?.seconds]);
  const [textFile, setTextFile] = useState("");
  const onPreviewText = useCallback((value: PreviewText) => {
    setText(value);
    setTextFile(file?.id ?? "");
  }, [file?.id]);
  const followLive = () => {
    select("");
    target("");
    setFile("");
    jump(undefined);
    setCompare(false);
    toggleOriginal(true);
  };
  useEffect(() => {
    if (preview.current) preview.current.scrollTop = 0;
  }, [reading?.key, page?.doc]);
  useEffect(() => { followFile(file?.id ?? ""); }, [file?.id, followFile]);
  // Reopening the same file from the rail also clears a pinned citation or comparison.
  const [openedSelection, opened] = useState(fileSelection);
  if (openedSelection !== fileSelection) {
    opened(fileSelection);
    jump(undefined);
    setText(null);
    setCompare(false);
    toggleOriginal(true);
  }
  const shown = active.length ? active : steps.slice(-1);
  const stream =
    shown.map((s) => [s.title, s.thinking, s.progress, s.output].filter(Boolean).join("\n")).join("\n\n") ||
    (live ? progressLines(output ?? "") : output) ||
    run?.summary;
  const tail = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && tail.current) tail.current.scrollTop = tail.current.scrollHeight;
  }, [stream]);
  const action = async (fn: () => Promise<unknown>) => {
    try {
      fail("");
      await fn();
    } catch (e) {
      fail((e as Error).message);
    }
  };
  const update = async (patch: Partial<Controls>) => {
    if (!id || !live) throw new Error("No active run.");
    const next = {
      ...control,
      ...patch,
      reviews: { ...control.reviews, ...patch.reviews },
    };
    await changeControls(id, patch);
    setControl(next);
  };
  const repair = async (weeksToRender: number[], instruction = note, section = concept) => {
    if (section) {
      if (!page || !book || current.state !== "ready")
        throw new Error("Open a checked, published page before rewriting a section.");
      const original = [
        ...new DOMParser().parseFromString(page.html, "text/html").querySelectorAll("section[data-concept]"),
      ].find((s) => s.getAttribute("data-concept") === section);
      if (!original) throw new Error("Choose a section of this page.");
      const previous = [original.textContent, page.tools?.[section]].filter(Boolean).join("\n");
      await startPipeline(course, "pages", {
        weeksToRender: [week],
        commentary: true,
        studio: {
          kind: page.kind,
          section,
          title: page.title,
          previous,
          instruction: instruction.trim() || "Check and improve this section while preserving its purpose.",
        },
      });
      instruct("");
      return;
    }
    const fresh = (await db.entities.get(course.id)) as FolderEntity;
    await startPipeline(fresh, "pages", { weeksToRender, commentary: true });
    instruct("");
  };
  const propose = (replacement?: { concept: string; body: string }) =>
    action(async () => {
      if (!current) return;
      review({
        jobId: "revision-" + crypto.randomUUID(),
        result: pageRevision(code, current, replacement),
      });
    });
  const warnings = Object.values(snapshots).filter((s) => s.warnings.length);
  const ready = Object.values(snapshots).filter((s) => s.state === "ready").length;
  const [info, report] = useState("");
  const command = async (message: string) => {
    const handled = await pipelineCommand(message, {
      week,
      weeks,
      skip: control.skip,
      update,
      repair: (n) => repair([n], "", ""),
      create: (n, instruction) =>
        startPipeline(course, "pages", {
          weeksToRender: [n],
          commentary: true,
          studio: { kind: `custom-${crypto.randomUUID()}`, instruction },
        }),
      rewrite: concept ? (arg) => repair([week], arg) : undefined,
    });
    if (!handled) return false;
    report(message + " · requested");
    return true;
  };
  return (
    <>
      {live && editingRoute && (
        <RunRecovery control={control} status={recovery} models={models} close={() => editRoute(false)}
          reload={async () => setModels(liveModels(await processingCatalog(true)))} update={update} />
      )}
      <header>
        {revision && (
          <RefreshPreview
            courseId={course.id}
            pending={revision}
            onClose={() => review(null)}
            onApplied={() => {
              review(null);
              editText(null);
            }}
          />
        )}
        <button aria-pressed={left} onClick={() => toggleLeft(!left)}>
          Pages · {ready} ready
        </button>
        <button aria-pressed={original} onClick={() => toggleOriginal(!original)}>
          Original
        </button>
        <button aria-pressed={right} onClick={() => { if (!right && tab === "Study pages") setTab("Inspector"); toggleRight(!right); }}>
          {right ? "Hide panel" : "Inspector & chat"}
        </button>
        {live && <button onClick={() => editRoute(true)}>Models & recovery{recovery?.failedCount ? " · " + recovery.failedCount + " failed" : ""}</button>}
        {live && (
          <button onClick={() => void action(() => update({ paused: !control.paused }))}>
            {control.paused ? "Resume" : "Pause after current calls"}
          </button>
        )}
        <label title="Controls jobs started on this device">
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> Review before publishing
        </label>
      </header>
      {error && <p role="alert">{error}</p>}
      {live && <LiveProgress value={progress} />}
      <div className="pw-body">
        {left && (
          <nav>
            <button
              aria-pressed={!pick && !publishedId}
              onClick={followLive}
            >
              Follow generation
            </button>
            {!!books?.length && (
              <select
                aria-label="Published notebooks"
                value={publishedId}
                onChange={(e) => {
                  publishFocus(e.target.value);
                  target("");
                  setCompare(false);
                }}
              >
                <option value="">Browse published notebooks</option>
                {books
                  .filter((b) => /\/w\d+\/(overview|reference|custom-[a-z0-9-]+)$/.test(b.data.doc ?? ""))
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.data.title}
                    </option>
                  ))}
              </select>
            )}
            <select aria-label="Group pages" value={grouping} onChange={(e) => groupBy(e.target.value)}>
              {["Week", "Concept", "Source", "Run order", "Attention"].map((g) => (
                <option key={g}>{g}</option>
              ))}
            </select>
            {grouping !== "Week" && !navigation.length && (
              <p>{grouping === "Attention" ? "No warnings or holds." : "Pages appear here as they are written."}</p>
            )}
            {navigation.map(([name, keys]) => (
              <div key={name}>
                <h3 className="break-words">{name}</h3>
                {keys.map((k) => (
                  <button
                    key={k}
                    aria-pressed={key === k}
                    onClick={() => {
                      select(k);
                      target("");
                    }}
                  >
                    W{snapshots[k].page.week} · {snapshots[k].page.title} <small>{snapshots[k].state}</small>
                  </button>
                ))}
              </div>
            ))}
            {grouping === "Week" &&
              weeks.map((w) => (
                <div key={w}>
                  <h3>Week {w}</h3>
                  {kinds(w).map((kind) => {
                    const k = keyOf(w, kind),
                      s = snapshots[k];
                    return (
                      <button
                        key={k}
                        aria-pressed={key === k}
                        onClick={() => {
                          select(k);
                          target("");
                        }}
                      >
                        {s?.page.kind.startsWith("custom-") ? s.page.title : kind}{" "}
                        <small>
                          {s?.warnings.length ? "⚠ " : ""}
                          {s?.state ?? (control.skip.includes(w) ? "Skipped" : "—")}
                        </small>
                      </button>
                    );
                  })}
                </div>
              ))}
            {!weeks.length && <p>Propose and approve concepts in Sources to plan your weeks.</p>}
          </nav>
        )}
        <div className="pw-center">
          <div className="pw-stream">
            <h3>Model output
              {tokens && (
                <span className="float-right" title={tokens.reported + " of " + tokens.calls + " calls reported usage"}>
                  {spent.toLocaleString()}{ceiling > 0 && " / " + ceiling.toLocaleString()} tokens
                </span>
              )}
            </h3>
            {live && ceiling > 0 && spent >= ceiling && (
              <div role="status">Token limit reached. Raise it under Controls to continue.</div>
            )}
            <pre
              ref={tail}
              onScroll={(e) => {
                const el = e.currentTarget;
                follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
              }}
            >
              {stream || "Waiting for model activity"}
            </pre>
          </div>
          <div className="pw-pair">
            {compare && book ? (
              <PublishedVersion key={book.id} id={book.id} close={() => setCompare(false)} />
            ) : (
              original && (
                <div className="pw-source">
                  <header>
                    <select
                      aria-label="Original file"
                      value={fileId}
                      onChange={(e) => {
                        const id = e.target.value;
                        setFile(id);
                        jump(undefined);
                        setText(null);
                        if (id)
                          preview.current
                            ?.querySelector(`[data-source="${CSS.escape(id)}"]`)
                            ?.scrollIntoView({ block: "center" });
                      }}
                    >
                      <option value="">Auto{file ? " · " + file.data.name : ""}{autoLocation.page ? " · p. " + autoLocation.page : ""}</option>
                      {sources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.data.name}
                        </option>
                      ))}
                    </select>
                  </header>
                  <div className="min-h-0 flex-1">
                    {host.status === "ready" && file ? (
                      <SourcePreview
                        key={file.id}
                        host={host.host}
                        course={code}
                        source={file}
                        location={fileId ? location : autoLocation}
                        onText={onPreviewText}
                        onOpenPath={(path) => {
                          const next = sources.find((s) => s.data.path === path);
                          if (!next) return false;
                          setFile(next.id);
                          setText(null);
                          jump(undefined);
                          return true;
                        }}
                      />
                    ) : (
                      <p className="p-4 text-slate-500">{!file && live ? "Waiting for the current source. You can also pick an original above." : !file ? "Add files to the course folder and scan it to view originals here." :
                        host.status === "loading" ? "Finding the Mac…" : host.status === "error" ? host.error : "Connect the Mac bridge to view course files."}</p>
                    )}
                  </div>
                </div>
              )
            )}
            <div ref={preview} className="pw-preview">
              <header>
                <strong>{page?.title ?? (reading ? "Live extraction" : "Page preview")}</strong>
                {early && <button onClick={() => select(key)}>Week {early.week} draft</button>}
                {live && (fileId || pick || publishedId || compare) && (
                  <button onClick={followLive} aria-label="Follow live preview">Follow live</button>
                )}
                {book && (
                  <button aria-pressed={compare} onClick={() => setCompare(!compare)}>
                    Compare published
                  </button>
                )}
                {book && <Link to={`/notebook?id=${encodeURIComponent(book.id)}`}>Open notebook ↗</Link>}
              </header>
              {current?.state === "draft" && <p role="status">{page?.provisional
                ? "Early draft · Verified excerpts so far. Updates as more files are read."
                : "Draft · citations and writing still under review"}</p>}
              {current?.warnings.map((w) => (
                <p role="alert" key={w}>
                  {w}{" "}
                  <button
                    className="underline"
                    onClick={() => {
                      toggleRight(true);
                      setTab("Controls");
                    }}
                  >
                    Repair options
                  </button>
                </p>
              ))}
              {typeof sections === "string" ? (
                <p role="alert">{sections}</p>
              ) : sections ? (
                sections.sections.map(
                  (s, i) =>
                    s.html && (
                      <PreviewSection
                        key={s.html.concept ?? i}
                        html={{
                          ...s.html,
                          tool: current?.state === "ready" ? page?.tools?.[s.html.concept ?? ""] : undefined,
                        }}
                        select={(c) => {
                          if (!publishedId) select(key);
                          target(c);
                        }}
                        show={(el) => {
                          const { source, sourcePage, t } = el.dataset;
                          if (source) {
                            setText(null);
                            setFile(source);
                            toggleOriginal(true);
                            setCompare(false);
                            jump({
                              page: Number(sourcePage) || undefined,
                              seconds: t && Number.isFinite(+t) ? +t : undefined,
                            });
                          }
                        }}
                      />
                    ),
                )
              ) : reading ? (
                <LiveReading reading={reading} original={!fileId && textFile === file?.id ? text : null} />
              ) : (
                <p>
                  {live
                    ? progress?.task || progress?.caption || "Waiting for the first draft…"
                    : "Open Pages to browse notebooks or Study pages to configure processing."}
                </p>
              )}
            </div>
          </div>
        </div>
        {right && (
          <aside aria-label="Course panel">
            <header>
              {["Study pages", "Inspector", "Controls", "Chat", "Plan", "Orphans"].map((t) => (
                <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
                  {t}{t === "Orphans" && board.orphanCount > 0 && " (" + board.orphanCount + ")"}
                </button>
              ))}
            </header>
            {tab === "Study pages" && board.studyPanel}
            {tab === "Orphans" && board.orphansPanel}
            {tab === "Inspector" && (
              <div className="pw-detail">
                {tokens && (
                  <p>
                    {tokens.calls} calls · {tokens.input.toLocaleString()} input · {tokens.output.toLocaleString()} output
                    tokens · {tokens.reported} calls reported usage
                    {tokens.cacheAmbiguous && <span> · Provider cache counts inconsistent. Cached share unknown.</span>}
                    {tokens.phaseMs && tokens.reported>0 && <span> · {Math.round(Object.values(tokens.phaseMs).reduce((n,t)=>n+t,0)/tokens.reported/1000)} s per reported call</span>}
                    {tokens.cached !== undefined && <span> · {tokens.cached.toLocaleString()} cached input tokens</span>}
                  </p>
                )}
                {!!stages.length && (
                  <table className="mb-3 w-full text-right text-xs tabular-nums">
                    <caption className="mb-1 text-left font-medium">Reported tokens by stage</caption>
                    <thead>
                      <tr><th className="text-left">Stage</th><th>Calls</th><th>Input</th><th>Output</th></tr>
                    </thead>
                    <tbody>
                      {stages.map((s) => (
                        <tr key={s.id} className="border-t border-slate-100">
                          <th className="py-1 text-left font-normal">{s.label}</th>
                          <td>{s.calls}</td><td>{s.input.toLocaleString()}</td><td>{s.output.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {id && <PipelineRun jobId={id} live={live} />}
                <h3>Prompts, inputs & results</h3>
                {steps
                  .filter((s) => s.phase)
                  .map((s) => (
                    <button
                      key={s.id}
                      onClick={() =>
                        void action(async () => {
                          const r = await fetch(workspaceURL(id!) + "?key=" + encodeURIComponent("call/" + s.id));
                          const row = (await r.json()).rows?.[0];
                          inspect(row ? JSON.stringify(JSON.parse(row.data), null, 2) : "No saved input for this call.");
                        })
                      }
                    >
                      {s.title}
                    </button>
                  ))}
                {artifact && <pre>{artifact}</pre>}
              </div>
            )}
            {tab === "Plan" && (
              <div className="pw-detail">
                <h3>Course defaults on this device</h3>
                <label>
                  <input
                    type="checkbox"
                    checked={policy.adaptive}
                    onChange={(e) => configure({ ...policy, adaptive: e.target.checked })}
                  />{" "}
                  AI planning
                </label>
                <p>Plan the teaching approach and order. The planner can add custom activities. Planning and each activity use additional model calls and skip the plain first pass.</p>
                <textarea
                  aria-label="Course preferences"
                  placeholder="Preferences for future writing…"
                  maxLength={1000}
                  value={policy.instructions}
                  onChange={(e) => configure({ ...policy, instructions: e.target.value })}
                />
                <label>
                  Parallel writing calls
                  <select value={policy.writers} onChange={(e) => configure({ ...policy, writers: Number(e.target.value) })}>
                    <option value="0">Bridge setting</option>
                    {[1, 2, 3, 4].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </label>
                <label>
                  OCR &amp; passage extraction model
                  <select
                    value={policy.mechanicalModel ?? "auto"}
                    onChange={(e) => configure({ ...policy, mechanicalModel: e.target.value })}
                  >
                    <option value="auto">Auto (Sonnet for Opus runs)</option>
                    <option value="primary">Same as primary model</option>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </label>
                <p>
                  <label>
                    <input
                      type="checkbox"
                      checked={policy.separateReview ?? false}
                      onChange={(e) =>
                        configure({
                          ...policy,
                          separateReview: e.target.checked,
                        })
                      }
                    />{" "}
                    Prefer the first fallback model for citation review
                  </label>
                </p>
                <label>
                  Model call limit per job (0 for unlimited)
                  <input
                    type="number"
                    min="0"
                    max="10000"
                    value={policy.maxCalls ?? 0}
                    onChange={(e) =>
                      configure({
                        ...policy,
                        maxCalls: Math.min(10000, Math.max(0, Math.floor(Number(e.target.value)))),
                      })
                    }
                  />
                </label>
                <label>
                  Token limit per job (0 for unlimited)
                  <input type="number" min="0" max="1000000000" value={policy.maxTokens ?? 0}
                    onChange={(e) => configure({ ...policy, maxTokens: Math.max(0, Math.min(1e9, Math.floor(Number(e.target.value)))) })} />
                </label>
                <p>Pauses new calls after reported input and output reach the limit, including cached input. In-flight calls finish. Providers may omit usage.</p>
                <h3>Daily scan and processing</h3>
                <input
                  type="time"
                  aria-label="Daily scan time"
                  value={schedule}
                  onChange={(e) => scheduleAt(e.target.value)}
                />
                {!!schedule && <button onClick={() => scheduleAt("")}>Turn off</button>}
                <p>
                  {inMacApp()
                    ? "The Mac bridge reopens padSync in the background for scheduled scans and unfinished jobs. Keep your Mac signed in. Missed scans catch up on wake."
                    : "Browser schedules run while this profile is open. Set a schedule in the Mac app for unattended processing."}{" "}
                  Processes changed files after a complete scan with approved concepts.
                </p>
                <h3>Writing workflow · current settings</h3>
                <div className="pw-graph">
                  <div>Read and check sources</div>
                  <span aria-hidden>↓</span>
                  {policy.adaptive && (
                    <>
                      <div>Plan sequence</div>
                      <span aria-hidden>↓</span>
                    </>
                  )}
                  <div>Week {week || "…"} · shared evidence</div>
                  <span aria-hidden>↓</span>
                  <div>Writing and citation checks</div>
                  <span aria-hidden>↙　　　↘</span>
                  <section>
                    {kinds(week).map((kind) => {
                      const k = keyOf(week, kind);
                      return (
                        <button key={kind} disabled={!week} onClick={() => select(k)}>
                          {snapshots[k]?.page.title ?? kind}
                          <br />
                          {snapshots[k]?.state ?? "Waiting"}
                        </button>
                      );
                    })}
                  </section>
                </div>
                <h3>Execution sequence</h3>
                <ol className="pw-flow">
                  {steps
                    .filter((s) => s.phase)
                    .sort((a, b) => a.createdAt - b.createdAt)
                    .map((s) => (
                      <li key={s.id}>
                        {s.title}
                        <br />
                        <small>
                          {s.status} · {s.model}
                        </small>
                      </li>
                    ))}
                </ol>
              </div>
            )}
            {tab === "Controls" && (
              <div className="pw-detail">
                {live && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const maxCalls = Number(new FormData(e.currentTarget).get("limit"));
                      const maxTokens = Number(new FormData(e.currentTarget).get("tokens"));
                      void action(() => update({ maxCalls, maxTokens }));
                    }}
                  >
                    <label>
                      Call limit for this job (0 for unlimited)
                      <input
                        name="limit"
                        type="number"
                        min="0"
                        max="10000"
                        required
                        key={control.maxCalls ?? usage?.maxCalls ?? 0}
                        defaultValue={control.maxCalls ?? usage?.maxCalls ?? policy.maxCalls ?? 0}
                      />
                    </label>
                    <label>
                      Token limit for this job (0 for unlimited)
                      <input name="tokens" type="number" min="0" max="1000000000" required
                        key={"tokens-" + (control.maxTokens ?? usage?.maxTokens ?? policy.maxTokens ?? 0)}
                        defaultValue={control.maxTokens ?? usage?.maxTokens ?? policy.maxTokens ?? 0} />
                    </label>
                    <button className="btn btn-secondary btn-sm">Apply limits</button>
                  </form>
                )}
                {Number.isFinite(week) && (
                  <>
                    {current?.state === "ready" && (
                      <>
                        <h3>Page revision</h3>
                        {!stored && <button onClick={() => void propose()}>Review and apply this version</button>}
                        <p>Select a section in the preview to edit it. The source file stays unchanged.</p>
                        {!stored && concept && (
                          <button
                            onClick={() => {
                              const section = [
                                ...new DOMParser()
                                  .parseFromString(current.page.html, "text/html")
                                  .querySelectorAll("section[data-concept]"),
                              ].find((s) => s.getAttribute("data-concept") === concept);
                              if (section)
                                editText({
                                  concept,
                                  body: section.textContent?.trim() ?? "",
                                  page: current.page.doc,
                                });
                            }}
                          >
                            Edit {concept} as text
                          </button>
                        )}
                        {edit && edit.page === current.page.doc && (
                          <>
                            <p>
                              Replacing {edit.concept} with your own text removes its generated formatting, citations and
                              solution. Review the impact before applying.
                            </p>
                            <textarea
                              aria-label="Section text"
                              rows={10}
                              value={edit.body}
                              onChange={(e) => editText({ ...edit, body: e.target.value })}
                            />
                            <button onClick={() => void propose(edit)}>Preview replacement</button>
                            <button onClick={() => editText(null)}>Discard edit</button>
                          </>
                        )}
                      </>
                    )}
                    {page && !stored && live && (
                      <>
                        <h3>Publication · {control.reviews?.[page.doc] ?? (manual ? "Review" : "Automatic")}</h3>
                        <p>
                          Existing notebook changes still go through refresh review. Rejecting a revision leaves the current
                          notebook in place.
                        </p>
                        {(["approve", "hold", "reject"] as const).map((choice) => (
                          <button
                            key={choice}
                            disabled={choice === "approve" && current.state !== "ready"}
                            onClick={() => void action(() => update({ reviews: { [page.doc]: choice } }))}
                          >
                            {choice === "approve"
                              ? "Approve page"
                              : choice === "hold"
                                ? "Hold for review"
                                : "Reject revision"}
                          </button>
                        ))}
                      </>
                    )}
                    <h3>Week {week}</h3>
                    {live && (
                      <>
                        <button title="Changes writing order. Choose weeks before processing to limit file reading." onClick={() => void action(() => update({ priority: week }))}>
                          {control.priority === week ? "Prioritized" : "Write next"}
                        </button>
                        <button
                          onClick={() =>
                            void action(() =>
                              update({
                                skip: control.skip.includes(week)
                                  ? control.skip.filter((w) => w !== week)
                                  : [...control.skip, week],
                              }),
                            )
                          }
                        >
                          {control.skip.includes(week) ? "Restore week" : "Skip writing"}
                        </button>
                      </>
                    )}
                    <button onClick={() => void action(() => repair([week], "", ""))}>Render week again</button>
                    {!!warnings.length && (
                      <button
                        onClick={() => void action(() => repair([...new Set(warnings.map((s) => s.page.week))], "", ""))}
                      >
                        Retry all flagged weeks
                      </button>
                    )}
                    <h3>Create a page · Week {week}</h3>
                    <textarea
                      aria-label="Custom page brief"
                      value={brief}
                      onChange={(e) => describe(e.target.value)}
                      maxLength={4000}
                      placeholder="Build an interactive graph with sliders and a short worked example…"
                    />
                    <button
                      disabled={!brief.trim()}
                      onClick={() =>
                        void action(async () => {
                          await startPipeline(course, "pages", {
                            weeksToRender: [week],
                            commentary: true,
                            studio: {
                              kind: `custom-${crypto.randomUUID()}`,
                              instruction: brief,
                            },
                          });
                          describe("");
                        })
                      }
                    >
                      Create custom page
                    </button>
                    <h3>Writing instructions</h3>
                    <select aria-label="Section" value={concept} onChange={(e) => target(e.target.value)}>
                      <option value="">Remaining weeks</option>
                      {sections &&
                        typeof sections !== "string" &&
                        sections.sections.map(
                          (s) =>
                            s.html?.concept && (
                              <option key={s.html.concept} value={s.html.concept}>
                                {s.title ?? s.html.concept}
                              </option>
                            ),
                        )}
                    </select>
                    <textarea
                      placeholder="Explain the derivation step by step…"
                      value={note}
                      maxLength={4000}
                      onChange={(e) => instruct(e.target.value)}
                    />
                    <button
                      disabled={concept ? !book || current?.state !== "ready" : !note.trim() || !live}
                      onClick={() => void action(() => (concept ? repair([week]) : update({ instructions: note })))}
                    >
                      {concept ? "Rewrite section" : "Direct upcoming weeks"}
                    </button>
                    {control.instructions && <p>{control.instructions}</p>}
                  </>
                )}
              </div>
            )}
            <div className="min-h-0 flex-1" hidden={tab !== "Chat"}>
              <ChatPanel
                mode="drawing"
                visible={tab === "Chat"}
                notebookId={`sources:${course.id}`}
                notebookTitle={course.data.name + " sources"}
                sections={[]}
                current={null}
                selection={null}
                sectionEl={() => undefined}
                ipad={null}
                source={{
                  chip: <small>{info || file?.data.name || code}</small>,
                  command,
                  intro: {
                    text: "Discuss this run or use /pause, /resume, /next 5, /skip 5, /direct instructions, /repair 5 /create 5 description or /rewrite instructions.",
                    suggestions: ["Explain the current run", "What needs repair?"],
                  },
                  prepare: async () => {
                    const files = sourcesBundle({
                      course: code,
                      sources,
                      file: file ?? null,
                      text,
                    });
                    files.push({
                      path: "source/run.json",
                      mime: "application/json",
                      text: JSON.stringify({
                        commandGuide,
                        control,
                        week,
                        concept,
                        warnings: current?.warnings,
                        steps: steps.map((s) => [s.title, s.status]),
                        preview: page?.html.replace(/data:image[^"]+/g, "").slice(0, 30000),
                      }),
                    });
                    const bytes = files.reduce((n, f) => n + new TextEncoder().encode(f.text ?? "").length, 0);
                    return {
                      files,
                      context: {
                        scope: "sources",
                        sectionIds: [],
                        label: "Pipeline",
                        bytes,
                        tokens: Math.round(bytes / 4),
                      },
                      options: { allowEdits: false },
                    };
                  },
                }}
              />
            </div>
          </aside>
        )}
      </div>
    </>
  );
}

function PublishedVersion({ id, close }: { id: string; close(): void }) {
  const sections = useLiveQuery(async () => {
    const rows = (await db.entities.where("[notebookId+kind]").equals([id, "section"]).toArray()) as SectionEntity[];
    return rows.filter((s) => !s.deleted && s.data.html && !s.data.orphaned).sort((a, b) => a.data.order - b.data.order);
  }, [id]);
  return (
    <div className="pw-source">
      <header>
        <strong>Published content</strong>
        <button onClick={close}>Show source</button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {sections?.map((s) => (
          <PreviewSection key={s.id} html={s.data.html!} select={() => {}} show={() => {}} />
        ))}
      </div>
    </div>
  );
}

function PreviewSection({
  html,
  select,
  show,
}: {
  html: Parameters<typeof htmlPx>[0];
  select(v: string): void;
  show(v: HTMLElement): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const width = htmlPx(html);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setScale(Math.min(1, entry.contentRect.width / width)));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, [width]);
  return (
    <div
      ref={ref}
      onClick={(e) => {
        select(html.concept ?? "");
        const source = (e.target as HTMLElement).closest<HTMLElement>("[data-source]");
        if (source) show(source);
      }}
    >
      <div style={{ zoom: scale }}>
        {html.tool && <CourseTool code={html.tool} title={html.concept ?? "Study activity"} />}
        <HtmlColumn html={html} />
      </div>
    </div>
  );
}

function LiveProgress({ value }: { value?: PipelineProgress }) {
  if (!value) return <p className="bg-white px-3 py-2" role="status">Queued · Waiting for the Mac bridge</p>;
  const { position, total, done = 0, model, caption, file, task, failed, blocked, message, active, status } = value;
  return (
    <section className="pw-progress" aria-label="Live progress">
      <div>
        <strong className={blocked ? "text-amber-800" : "text-teal-800"} role="status">{status}</strong>
        {position && <strong>{position}</strong>}
        {!blocked && <span>{caption}</span>}
        {!blocked && model && <span className="truncate text-slate-600" title={model}>{model}</span>}
        {!!total && <strong className="ml-auto">{Math.floor(done * 100 / total)}%</strong>}
      </div>
      {!!total && <progress aria-label={value.stage === "weeks" ? "Week progress" : "File progress"} value={done} max={total} />}
      <div className="text-xs text-slate-600">
        <span className="mr-auto truncate" title={task ?? file}>{file || task}</span>
        {active > 1 && <span>{active} active calls</span>}
        {!!total && <span>{done} finished</span>}
        {!!failed && <strong className="text-amber-800">{failed} failed</strong>}
      </div>
      {message && <p className="text-amber-800">{message}{status === "Limit reached" && ". Adjust in Controls."}</p>}
    </section>
  );
}

function LiveReading({ reading, original }: { reading: ReadingPreview; original: PreviewText }) {
  return (
    <div className="space-y-3 p-4">
      <div className="text-xs text-slate-500">{reading.title}</div>
      <h3 className="break-words font-semibold">{reading.file}</h3>
      {!!reading.pages.length && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          Pages {reading.pages.map(n => <span key={n} className={n === reading.page ? "rounded bg-indigo-100 px-2 text-indigo-900" : ""}>{n}</span>)}
        </div>
      )}
      {reading.excerpts.length ? (
        <>
          <p className="text-xs text-slate-500">{reading.streaming ? "Draft extraction · Streaming" : "Latest extraction · Before page review"}</p>
          {reading.excerpts.map((e, i) => (
            <article key={i}>
              <h4 className="font-semibold">{e.title}</h4>
              <div className="prose-pad" dangerouslySetInnerHTML={{ __html: renderMarkdown(e.text) }} />
            </article>
          ))}
          {reading.outcome && <div className="prose-pad" dangerouslySetInnerHTML={{ __html: renderMarkdown(reading.outcome) }} />}
        </>
      ) : (
        <>
          <p>Waiting for model output</p>
          {original?.body && <><h4>Original text · {original.label}</h4><p className="whitespace-pre-wrap">{original.body.slice(0, 8000)}</p></>}
        </>
      )}
      <p className="text-xs text-slate-500">The study page opens here when writing begins.</p>
    </div>
  );
}
