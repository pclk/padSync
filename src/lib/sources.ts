import { withoutSourceSemantic } from "../../bridge/page-tree";
import { nanoid } from "nanoid";
import { db } from "./db";
import { logEvent, newEntity, pageCount, putEntities } from "./store";
import { onShelf } from "./reading";
import { weeklyPage } from "./weekly-pages";
import { needsProcessing, withUse, type FileUse } from "./supplementary";
import type { Entity, FolderEntity, ImageEntity, NotebookEntity, SectionEntity, SourceClass, SourceData, SourceEntity, StrokeEntity, TextBoxEntity } from "./types";

// Sources (plan §9, docs/developer/10-courses-and-pipeline.md): the files a course's material comes from. A course is a
// library folder with a `course.code`; its files sit on the Mac in ~/padSync/Courses/<code>/.
// "Update sources" asks the Mac bridge to scan that folder (bridge/sources.ts) and this file
// turns the scan into `source` rows: new, changed, deleted, or as they were. Processing them
// (Lectern, the breakdown, page generation) is the pipeline's job; it marks them processed.
//
// Provenance: a section made from a source lists it in `data.sources` (attachmentId = the
// source's id), and every element of an HTML page taken from it carries data-source="<id>".
// Removing a source removes those, after showing the trace; a section left empty goes to the
// course's orphan tray with its ink, never deleted.

/** The scan a sources job returns (bridge/sources.ts ScanReport). */
export interface ScanReport {
  version: 1;
  course: string;
  folder: string;
  found: boolean;
  files: { path: string; size: number; mtime: number; sha256: string; class: SourceClass }[];
  skipped: string[];
  scannedAt: number;
  /** False when some of the folder wasn't listed (see the fields below); absent from older bridges. */
  complete?: boolean;
  /** The file limit was reached: files past it, anywhere, weren't listed. */
  truncated?: boolean;
  /** Folders that couldn't be listed, relative to the course ("" is the course folder). */
  unreadableDirs?: string[];
  /** Files found but not read. */
  unreadableFiles?: string[];
  /** What came down first (bridge/canvas.ts, bridge/panopto.ts). */
  canvas?: { files: number; downloaded: string[]; announcements: number; errors: string[] };
  panopto?: { listed: number; downloaded: string[]; errors: string[] };
}

/** "Canvas: 2 files, 1 announcement · Panopto: 1 recording", and any problems. */
export function downloadSummary(scan: Pick<ScanReport, "canvas" | "panopto">) {
  const parts: string[] = [];
  const errors: string[] = [];
  if (scan.canvas) {
    const c = scan.canvas;
    parts.push(`Canvas: ${c.downloaded.length || c.announcements ? [c.downloaded.length && `${c.downloaded.length} file${c.downloaded.length === 1 ? "" : "s"}`, c.announcements && `${c.announcements} announcement${c.announcements === 1 ? "" : "s"}`].filter(Boolean).join(", ") : "nothing new"}`);
    errors.push(...c.errors.map((e) => `Canvas: ${e}`));
  }
  if (scan.panopto) {
    const n = scan.panopto.downloaded.length;
    parts.push(`Panopto: ${n ? `${n} recording${n === 1 ? "" : "s"}` : "nothing new"}`);
    errors.push(...scan.panopto.errors.map((e) => `Panopto: ${e}`));
  }
  return { line: parts.join(" · "), errors };
}

export function parseScan(output: string): ScanReport | null {
  try {
    const r = JSON.parse(output) as ScanReport;
    return r && r.version === 1 && Array.isArray(r.files) ? r : null;
  } catch {
    return null;
  }
}

/** The scan from a finished sources job: scan.json (bridges that send it as a file), else the
 *  output (older bridges, which put the JSON there). */
export function parseScanJob(job: { output?: string; resultFiles?: { path: string; text?: string }[] }): ScanReport | null {
  const file = job.resultFiles?.find((f) => f.path === "scan.json")?.text;
  return (file !== undefined ? parseScan(file) : null) ?? parseScan(job.output ?? "");
}

/** Where a scan didn't look. Older bridges only listed skipped files: "<path> (<why>)", where
 *  "(over N files)" meant the file limit was reached. */
function blindSpots(scan: ScanReport) {
  if (scan.complete !== undefined || !scan.skipped.length)
    return { truncated: !!scan.truncated, dirs: scan.unreadableDirs ?? [], files: new Set(scan.unreadableFiles ?? []) };
  const files = new Set<string>();
  let truncated = false;
  for (const line of scan.skipped) {
    if (/\(over \d+ files\)$/.test(line)) truncated = true;
    else files.add(line.replace(/ \([^()]*\)$/, ""));
  }
  return { truncated, dirs: [] as string[], files };
}

/** Whether the scan looked where this path is, so its absence means the file is gone. */
export function isCovered(path: string, scan: ScanReport): boolean {
  const blind = blindSpots(scan);
  if (blind.truncated || blind.files.has(path)) return false;
  return !blind.dirs.some((d) => d === "" || path === d || path.startsWith(`${d}/`));
}

/** A course code is a folder name on the Mac (bridge/sources.ts COURSE_RE). */
export const COURSE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
/** A folder's course code, else a suggestion from its name ("CS1231S Discrete" → "CS1231S"). */
export const suggestCode = (name: string) => name.trim().split(/\s+/)[0]?.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "COURSE";

const DAY = 86_400_000;

export const baseName = (path: string) => path.split("/").pop() ?? path;

export interface ReconcileResult {
  rows: SourceEntity[];
  added: string[];
  changed: string[];
  deleted: string[];
  moved: string[];
  unchanged: number;
}

/**
 * The source rows a scan changes. Matched by path; a file whose content moved to a new path (same
 * fingerprint as one now missing) is the same source, moved. A missing file is marked deleted,
 * not removed: removing a source, and what it fed, is your call (removeSource). A scan of a
 * folder that doesn't exist changes nothing, and a partial scan only marks files gone where it
 * looked (isCovered): a folder it couldn't read or the file limit never deletes anything.
 */
export function reconcile(courseId: string, existing: SourceEntity[], scan: ScanReport, now = Date.now()): ReconcileResult {
  const out: ReconcileResult = { rows: [], added: [], changed: [], deleted: [], moved: [], unchanged: 0 };
  if (!scan.found) return out;
  const live = existing.filter((s) => !s.deleted && s.data.origin === "folder");
  const byPath = new Map(live.map((s) => [s.data.path, s]));
  const seen = new Set<string>();
  const fresh: ScanReport["files"] = [];
  for (const f of scan.files) {
    const s = byPath.get(f.path);
    if (!s) {
      fresh.push(f);
      continue;
    }
    seen.add(s.id);
    const d = s.data;
    if (d.fingerprint === f.sha256 && d.state !== "deleted") {
      out.unchanged++;
      // Rewritten only when something about it moved on (or once a day), so a scan doesn't resync every row.
      if (d.size !== f.size || d.modifiedAt !== f.mtime || now - d.seenAt > DAY) out.rows.push({ ...s, data: { ...d, seenAt: now, size: f.size, modifiedAt: f.mtime } });
      continue;
    }
    // Back after being missing, or new content. Content the pipeline already processed is processed
    // again; other new content is "changed" once processed, else still "new".
    const state = d.processed?.fingerprint === f.sha256 && !d.processed.parts?.length ? "processed" : d.processed ? "changed" : "new";
    if (d.state === "deleted") out.added.push(f.path);
    else out.changed.push(f.path);
    out.rows.push({ ...s, data: { ...d, fingerprint: f.sha256, size: f.size, modifiedAt: f.mtime, class: f.class, state, seenAt: now, error: undefined } });
  }
  // Unseen where the scan couldn't look is unknown, not missing: neither gone nor a move's origin.
  const missing = live.filter((s) => !seen.has(s.id) && isCovered(s.data.path, scan));
  for (const f of fresh) {
    const was = missing.find((s) => s.data.fingerprint === f.sha256 && !seen.has(s.id));
    if (was) {
      seen.add(was.id);
      out.moved.push(`${was.data.path} → ${f.path}`);
      out.rows.push({ ...was, data: { ...was.data, path: f.path, name: baseName(f.path), state: was.data.state === "deleted" ? (was.data.processed?.fingerprint === f.sha256 && !was.data.processed.parts?.length ? "processed" : "new") : was.data.state, seenAt: now, modifiedAt: f.mtime } });
      continue;
    }
    out.added.push(f.path);
    out.rows.push(newEntity<"source", SourceData>("source", courseId, "", {
      name: baseName(f.path), path: f.path, class: f.class, origin: "folder", fingerprint: f.sha256, size: f.size,
      modifiedAt: f.mtime, state: "new", addedAt: now, seenAt: now,
    }, nanoid()));
  }
  for (const s of missing) {
    if (seen.has(s.id) || s.data.state === "deleted") continue;
    out.deleted.push(s.data.path);
    out.rows.push({ ...s, data: { ...s.data, state: "deleted" } });
  }
  return out;
}

/** One line for the report: "3 new, 1 changed, 1 gone · 12 as before". */
export function summary(r: Pick<ReconcileResult, "added" | "changed" | "deleted" | "moved" | "unchanged">) {
  const parts = [
    r.added.length && `${r.added.length} new`,
    r.changed.length && `${r.changed.length} changed`,
    r.moved.length && `${r.moved.length} moved`,
    r.deleted.length && `${r.deleted.length} gone from the folder`,
  ].filter(Boolean);
  return `${parts.length ? parts.join(", ") : "Nothing new"}${r.unchanged ? ` · ${r.unchanged} as before` : ""}`;
}

export async function saveScan(courseId: string, scan: ScanReport) {
  const existing = await courseSources(courseId, true);
  const r = reconcile(courseId, existing, scan);
  await putEntities(r.rows);
  await logEvent(courseId, null, "sources_update", { found: scan.found, files: scan.files.length, added: r.added.length, changed: r.changed.length, deleted: r.deleted.length, moved: r.moved.length });
  return r;
}

export async function courseSources(courseId: string, includeDeleted = false): Promise<SourceEntity[]> {
  const rows = (await db.entities.where("[notebookId+kind]").equals([courseId, "source"]).toArray()) as SourceEntity[];
  return rows.filter((r) => includeDeleted || !r.deleted).sort((a, b) => a.data.path.localeCompare(b.data.path));
}

/** Files waiting for you: how many, and why ("2 new", "1 failed"). The sidebar and the course banner share it. */
export function pendingFiles(sources: readonly SourceEntity[]): { count: number; reasons: string[] } {
  const waiting = sources.filter((s) => needsProcessing(s.data));
  const states = (["new", "changed", "failed"] as const)
    .map((state) => ({ state, n: waiting.filter((s) => s.data.state === state).length }))
    .filter(({ n }) => n);
  return { count: states.reduce((sum, { n }) => sum + n, 0), reasons: states.map(({ state, n }) => `${n} ${state}`) };
}

/** The notebooks in a course: in its folder or any folder inside it. Books on the shelf never are. */
export async function courseNotebooks(courseId: string): Promise<NotebookEntity[]> {
  const all = (await db.entities.where("kind").anyOf("notebook", "folder").toArray()).filter((e) => !e.deleted) as (NotebookEntity | FolderEntity)[];
  const parent = new Map(all.filter((e) => e.kind === "folder").map((f) => [f.id, f.data.folderId ?? ""]));
  const inside = (id: string | undefined) => {
    for (const seen = new Set<string>(); id && !seen.has(id); id = parent.get(id)) {
      if (id === courseId) return true;
      seen.add(id);
    }
    return false;
  };
  return all.filter((e): e is NotebookEntity => e.kind === "notebook" && !onShelf(e.data) && inside(e.data.folderId));
}

/** Same soft deletion as the library. Recheck the exact published copy after confirmation. */
export async function deleteWeeklyPage(courseId: string, notebook: NotebookEntity) {
  await db.transaction("rw", db.entities, async () => {
    const current = (await courseNotebooks(courseId)).find(n => n.id === notebook.id);
    if (!current || !weeklyPage(current.data.doc) || current.data.doc !== notebook.data.doc || current.hlc !== notebook.hlc)
      throw new Error("That notebook has changed. Check this week again.");
    await putEntities([{ ...current, deleted: 1 }]);
  });
}

// A refresh marks even an empty section it soft-deletes. An offline device can still
// send annotations to that id. A section the learner deleted has no such marker.
export const retainedSection = (s: SectionEntity) => !s.deleted || !!s.data.orphaned;

async function courseSections(courseId: string) {
  const nbs = await courseNotebooks(courseId);
  const rows = (await Promise.all(nbs.map((nb) => db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()))).flat() as SectionEntity[];
  // In the library's order of things: by notebook, then page order.
  const titles = new Map(nbs.map((n) => [n.id, n.data.title]));
  const sections = rows.filter(retainedSection).sort((a, b) => (titles.get(a.notebookId) ?? "").localeCompare(titles.get(b.notebookId) ?? "") || a.notebookId.localeCompare(b.notebookId) || a.data.order - b.data.order);
  return { nbs, sections };
}

// ── Provenance ───────────────────────────────────────────────────────────────────────────────

export interface TraceItem {
  notebookId: string;
  notebookTitle: string;
  sectionId: string;
  sectionTitle: string;
  /** Elements of the section's page taken from the source (quotes, figures). */
  pieces: number;
  /** The section lists the source in data.sources. */
  listed: boolean;
  /** Nothing would be left of the section's content: it goes to the orphan tray. */
  empties: boolean;
}

const attr = (id: string) => `[data-source="${CSS.escape(id)}"]`;

/** The section's page without the source's pieces, and how many there were. */
async function withoutSource(body: string, id: string): Promise<{ body: string; pieces: number }> {
  const { sanitizeHtml } = await import("./html-page");
  const tpl = document.createElement("template");
  tpl.innerHTML = sanitizeHtml(body);
  const found = [...tpl.content.querySelectorAll(attr(id))];
  for (const el of found) el.remove();
  return { body: found.length ? tpl.innerHTML : body, pieces: found.length };
}

/** Text or a picture left: what keeps a section from being empty. A generated page's headings
 *  and other scaffolding (data-frame, bridge/pages.ts) don't count. */
function hasContent(body: string) {
  const tpl = document.createElement("template");
  tpl.innerHTML = body;
  for (const el of tpl.content.querySelectorAll("[data-frame]")) el.remove();
  return !!tpl.content.textContent?.trim() || !!tpl.content.querySelector("img, svg, math, figure, table");
}

/** Where a source was used: every section that lists it or has pieces of it. */
export async function sourceTrace(source: SourceEntity): Promise<TraceItem[]> {
  const { nbs, sections } = await courseSections(source.notebookId);
  const titles = new Map(nbs.map((n) => [n.id, n.data.title]));
  const out: TraceItem[] = [];
  for (const s of sections) {
    const d = s.data;
    const listed = !!d.sources?.some((x) => x.attachmentId === source.id);
    const after = d.html ? await withoutSource(d.html.body, source.id) : { body: "", pieces: 0 };
    if (!listed && !after.pieces) continue;
    const others = (d.sources ?? []).some((x) => x.attachmentId !== source.id);
    // Emptied: its page had only this source's pieces, and nothing else gives it content.
    const empties = !!d.html && after.pieces > 0 && !hasContent(after.body) && !d.blocks.length && !d.pdf && !others;
    out.push({
      notebookId: s.notebookId, notebookTitle: titles.get(s.notebookId) ?? "Notebook", sectionId: s.id,
      sectionTitle: d.title ?? "Untitled section", pieces: after.pieces, listed, empties,
    });
  }
  return out;
}

/** "Removes 4 pieces from 3 sections; 1 section goes to the orphan tray." */
export function traceSummary(t: TraceItem[]) {
  if (!t.length) return "Nothing in your notebooks comes from it.";
  const pieces = t.reduce((n, x) => n + x.pieces, 0);
  const emptied = t.filter((x) => x.empties).length;
  return [
    `Removes ${pieces ? `${pieces} piece${pieces === 1 ? "" : "s"} from ` : "its link to "}${t.length} section${t.length === 1 ? "" : "s"}`,
    emptied ? `; ${emptied} section${emptied === 1 ? "" : "s"} left empty go${emptied === 1 ? "es" : ""} to the orphan tray with ${emptied === 1 ? "its" : "their"} ink` : "",
    ".",
  ].join("");
}

/** Removes a source and what it fed, as the trace showed. Returns how many sections changed. */
export async function removeSource(source: SourceEntity): Promise<number> {
  const trace = await sourceTrace(source);
  const rows = (await db.entities.bulkGet(trace.map((t) => t.sectionId))).filter(Boolean) as SectionEntity[];
  const now = Date.now();
  const out: Entity[] = await Promise.all(rows.map(async (s) => {
    const t = trace.find((x) => x.sectionId === s.id)!;
    const d = { ...s.data };
    if (d.sources) d.sources = d.sources.filter((x) => x.attachmentId !== source.id);
    if (d.html && t.pieces) {
      d.html = { ...d.html, body: (await withoutSource(d.html.body, source.id)).body };
      if (d.html.semantic) d.html.semantic = withoutSourceSemantic(d.html.semantic, source.id);
    }
    if (t.empties) d.orphaned = { sourceId: source.id, sourceName: source.data.name, at: now };
    return { ...s, data: d };
  }));
  out.push({ ...source, deleted: 1 });
  await putEntities(out);
  await logEvent(source.notebookId, null, "source_remove", { source: source.id, name: source.data.name, sections: trace.length, orphaned: trace.filter((t) => t.empties).length });
  return trace.length;
}

// ── The orphan tray ──────────────────────────────────────────────────────────────────────────

export interface Orphan {
  section: SectionEntity;
  notebookTitle: string;
  /** Strokes, text boxes and pictures still on it. */
  ink: number;
}

export async function orphans(courseId: string): Promise<Orphan[]> {
  const { nbs, sections } = await courseSections(courseId);
  const titles = new Map(nbs.map((n) => [n.id, n.data.title]));
  const list = sections.filter((s) => s.data.orphaned);
  const tray = await Promise.all(list.map(async (section) => {
    return { section, notebookTitle: titles.get(section.notebookId) ?? "Notebook", ink: await pageCount(section.id, ["stroke", "textbox", "image"]) };
  }));
  // Empty removals stay out of the tray unless a live annotation arrives later.
  return tray.filter(({ section, ink }) => !section.deleted || ink > 0);
}

/** Puts the original section back in its notebook, with all its annotations. */
export async function restoreOrphan(section: SectionEntity) {
  await db.transaction("rw", db.entities, db.revisions, async () => {
    const row = (await db.entities.get(section.id)) as SectionEntity | undefined;
    if (!row?.data.orphaned || row.hlc !== section.hlc) return;
    if (row.deleted && !await pageCount(row.id, ["stroke", "textbox", "image"])) return;
    const { orphaned: _gone, ...data } = row.data;
    void _gone;
    await putEntities([{ ...row, deleted: 0, data }]);
  });
}

// ── Asking the Mac ───────────────────────────────────────────────────────────────────────────

// A scan runs no agent. Any bridge advertising sources can take it.
export const scanJobBody = (courseId: string, code: string) =>
  ({ kind: "sources", notebookId: courseId, agent: "claude", question: JSON.stringify({ course: code }) });

/** Queues Update sources for a course; the Mac bridge that's awake takes it. Returns the job id. */
export async function requestScan(courseId: string, code: string): Promise<string> {
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(scanJobBody(courseId, code)),
  });
  const body = (await res.json().catch(() => ({}))) as { job?: { id: string }; error?: string };
  if (!res.ok || !body.job) throw new Error(body.error ?? `Couldn't ask the Mac (HTTP ${res.status}).`);
  return body.job.id;
}

export interface ScanJob {
  id: string;
  status: "uploading" | "queued" | "running" | "done" | "error" | "cancelled";
  output: string;
  error: string | null;
  createdAt: string;
}

export async function getScanJob(id: string): Promise<ScanJob> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { job: ScanJob }).job;
}

/** Says how the course uses a file (src/lib/supplementary.ts). */
export async function setFileUse(source: SourceEntity, use: FileUse) {
  if (use === "textbook" && !/\.pdf$/i.test(source.data.path)) throw new Error("Only a PDF can be used as a textbook.");
  await putEntities([{ ...source, data: withUse(source.data, use) }]);
}

export async function markProcessed(sources: SourceEntity[], processed: boolean) {
  const now = Date.now();
  await putEntities(sources.map((s) => ({
    ...s,
    data: processed
      ? { ...s.data, state: "processed" as const, processed: { fingerprint: s.data.fingerprint, at: now }, error: undefined }
      : { ...s.data, state: "new" as const, processed: undefined },
  })));
}
