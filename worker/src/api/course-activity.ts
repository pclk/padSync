import { z } from "zod";
import { PHASE_LABELS, type RunStep } from "../../../src/lib/run-steps";
import type { JobFile, NewJob } from "./jobs";
import type { RoomContext } from "./types";

export const picks = z.array(z.object({
  id: z.string().min(1).max(250), fingerprint: z.string().min(1).max(128),
}).strict()).min(1).max(1000).refine(files => new Set(files.map(f => f.id)).size === files.length);
type Picked = z.infer<typeof picks>;
interface FileInfo {
  id: string; path: string; fingerprint?: string; week?: number; pages?: string;
  result?: string; note?: string;
}

export function sameFiles(a: Picked, b: Picked) {
  const map = new Map(a.map(f => [f.id, f.fingerprint]));
  return map.size === a.length && map.size === b.length && b.every(f => map.get(f.id) === f.fingerprint);
}

// Resolve IDs in the signed-in course. Never accept a path from the phone.
export function resolvePicks(room: RoomContext, course: string, files: Picked) {
  const rows = room.sql.exec<{ id: string; path: string; fingerprint: string }>(
    `select e.id, json_extract(e.data,'$.path') path, json_extract(e.data,'$.fingerprint') fingerprint
     from json_each(?) p join entities e on e.id=json_extract(p.value,'$.id')
     where e.kind='source' and e.notebook_id=? and e.deleted=0
       and json_extract(e.data,'$.state') in ('new','changed','failed','processed')`, JSON.stringify(files), course).toArray();
  return sameFiles(rows, files) && rows.every(r => typeof r.path === "string" && r.path.length <= 4096) ? rows : null;
}

function attachment(files: JobFile[], path: string): unknown {
  const text = files.find(f => f.path === path)?.text;
  if (text) try { return JSON.parse(text); } catch { /* Older or incomplete job. */ }
}

const pipeline = z.object({
  step: z.enum(["plan", "process", "assign"]),
  only: z.array(z.string()).optional(),
  sources: z.array(z.object({ id: z.string(), path: z.string(), fingerprint: z.string(), state: z.string() })),
  sourceWeeks: z.record(z.string(), z.number().int()).optional(),
  pageRanges: z.record(z.string(), z.string()).optional(),
});

// Keep only the chosen file metadata when the bridge drops its inputs. Sources
// also contains previously processed evidence used to write pages, not new work.
export function courseFiles(job: Pick<NewJob, "files" | "options">, selection?: Picked) {
  const plan = pipeline.safeParse(attachment(job.files, "pipeline.json")).data;
  if (!plan || (job.options.pipelineStep && plan.step !== job.options.pipelineStep)) return;
  const only = plan.only && new Set(plan.only);
  const files = plan.sources.filter(s => only ? only.has(s.id) : ["new", "changed", "failed"].includes(s.state));
  if (files.length > 1000 || new Set(files.map(f => f.id)).size !== files.length) return;
  if (selection && (!only || only.size !== selection.length || !sameFiles(files, selection))) return;
  return files.map(({ id, path, fingerprint }) => ({
    id, path, fingerprint, week: plan.sourceWeeks?.[id] || undefined, pages: plan.pageRanges?.[id],
  }));
}

export function saveFiles(room: RoomContext, id: string, files: FileInfo[], selected: boolean) {
  room.sql.exec("insert or replace into course_job_files(job_id,files,selected) values(?,?,?)",
    id, JSON.stringify(files), Number(selected));
}

export function selectedFiles(room: RoomContext, id: string): Picked | undefined {
  const row = room.sql.exec<{ files: string }>("select files from course_job_files where job_id=? and selected=1", id).toArray()[0];
  if (row) return (JSON.parse(row.files) as Picked).map(({ id, fingerprint }) => ({ id, fingerprint }));
}

const result = z.object({
  processed: z.array(z.object({ id: z.string(), units: z.number().int() })).optional(),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })).optional(),
  failed: z.array(z.object({ id: z.string(), error: z.string() })).optional(),
  sourcePlan: z.object({ files: z.array(z.object({ id: z.string(), use: z.string() })) }).optional(),
});
const scan = z.object({ files: z.array(z.object({ path: z.string() })), skipped: z.array(z.string()).optional() });

function fileReport(room: RoomContext, id: string, kind: string, done: boolean) {
  const files: FileInfo[] = JSON.parse(room.sql.exec<{ files: string }>(
    "select files from course_job_files where job_id=?", id).toArray()[0]?.files ?? "[]");
  if (!done) {
    if (!files.length && kind === "pipeline") {
      // A job already running at upgrade time still has its inputs.
      const row = room.sql.exec<{ files: string | null }>("select files from jobs where id=?", id).toArray()[0];
      if (row.files) return courseFiles({ files: JSON.parse(row.files), options: {} }) ?? [];
    }
    return files;
  }
  const returned = room.sql.exec<{ result_files: string | null }>("select result_files from jobs where id=?", id).toArray()[0];
  const data: JobFile[] = JSON.parse(returned.result_files ?? "[]");
  if (kind === "sources") {
    const report = scan.safeParse(attachment(data, "scan.json")).data;
    if (report) {
      report.files.forEach(({ path }, i) => files.push({ id: "file" + i, path, result: "Found" }));
      report.skipped?.forEach((path, i) => files.push({ id: "skip" + i, path, result: "Skipped" }));
    }
    return files;
  }
  const report = result.safeParse(attachment(data, "result.json")).data;
  const byId = new Map(files.map(f => [f.id, f]));
  function mark(id: string, result: string, note?: string) {
    const file = byId.get(id);
    if (file) Object.assign(file, { result, note: note?.slice(0, 320) });
  }
  for (const f of report?.sourcePlan?.files ?? []) mark(f.id, "Planned", f.use);
  for (const f of report?.processed ?? []) mark(f.id, "Processed", f.units === 1 ? "1 unit" : f.units + " units");
  for (const f of report?.skipped ?? []) mark(f.id, "Skipped", f.reason);
  for (const f of report?.failed ?? []) mark(f.id, "Failed", f.error);
  return files;
}

// A detail-only read. Never send job inputs, model transcripts, page HTML or
// raw scan JSON, and don't repeat the file list on every progress update.
export function courseActivity(room: RoomContext, a: { id: string; files: boolean }) {
  const job = room.sql.exec<{ kind: string; status: string; output: string; claimed_at: number | null }>(
    "select kind,status,substr(output,-12000) output,claimed_at from jobs where id=? and kind in ('pipeline','sources')", a.id).toArray()[0];
  if (!job) return null;
  const running = job.status === "running";
  // The running index finds long-lived calls even when many short calls finished since.
  const calls = (active: boolean) => room.sql.exec<{ data: string }>(
    `select data from job_subtasks where job_id=? and id not like '%t%' and updated_at>=?
       and json_extract(data,'$.status') ${active ? "='running'" : "not in ('running','queued')"}
     order by updated_at desc, rowid desc limit 24`, a.id, job.claimed_at ?? 0).toArray();
  const steps = [...(running ? calls(true) : []), ...calls(false)].slice(0, 24).map(r => {
      const { id, phase, title, model, source, status, error, createdAt, endedAt } = JSON.parse(r.data) as RunStep;
      return { id, phase: phase && PHASE_LABELS[phase], title, model, source: source?.name, status,
        error: error?.slice(0, 320), createdAt, endedAt };
    });
  const lines = running || job.kind === "pipeline"
    ? job.output.split("\n").filter(Boolean).slice(-12).reverse().map(line => line.slice(0, 400)) : [];
  return { status: job.status, steps, lines, ...(a.files ? { files: fileReport(room, a.id, job.kind, job.status === "done") } : {}) };
}
