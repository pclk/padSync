import type { BundleFile } from "./context";
import { parseAnchor, type CitationAnchor } from "./citations";
import { db } from "./db";
import { htmlText } from "./html-page";
import type { FolderEntity, NotebookEntity, SectionEntity, SourceData, SourceEntity } from "./types";

// Checking an explanation against the course's own evidence (FT-028), and which source wins when
// sources disagree (FT-029). The chat gets `course-evidence.md`: every passage of the course's
// Reference pages with its source id, concept and authority — the lecturer's own material first,
// then the course's (tutorials, recitations), then textbooks and outside references. The reply ends
// with a ```padsync-evidence-check block judging each step; a citation it makes to a source or
// concept that wasn't in that evidence is shown as unverified, never as a link.

// --- Authority (FT-029) ----------------------------------------------------------------------------

export type Authority = "lecturer" | "course" | "textbook" | "external";
/** Lower wins: the lecturer's convention is the default in course answers. */
export const AUTHORITY_RANK: Record<Authority, number> = { lecturer: 0, course: 1, textbook: 2, external: 3 };
export const AUTHORITY_TAG: Record<Authority, string> = { lecturer: "Lecturer", course: "Course", textbook: "Textbook", external: "External" };
const OUTSIDE = /(^|\/)(text ?books?|books?|readings?|references?)(\/|$)/i;

/** Whose words a source is: as set on the Sources page, else from its kind and where it sits (as bridge/compose.ts sourceKind). */
export function sourceAuthority(s: Pick<SourceData, "path" | "class" | "origin"> & { authority?: Authority }): Authority {
  if (s.authority) return s.authority;
  if (OUTSIDE.test(s.path)) return "textbook";
  if (s.class === "video" || s.origin === "panopto") return "lecturer";
  if (s.class === "problem" || /recitation|tutorial|tut\d|lab\b|handout/i.test(s.path)) return "course";
  return "lecturer";
}

/** The lecturer-first rule, as the chat and the Reference composer are told it. */
export const LECTURER_FIRST =
  "When sources disagree on a definition, convention or assumption, use the lecturer's (passages tagged [Lecturer]) in your answer and say so; " +
  "explain in a sentence or two how the assumptions differ; cite both. Course material ([Course]) comes next, textbooks and outside references ([Textbook], [External]) last.";

// --- The evidence file ------------------------------------------------------------------------------

export const EVIDENCE_PROMPT_ID = "evidence";
export const EVIDENCE_PROMPT_TEXT =
  "Check my explanation on this page against the course's own definitions and theorems: flag each step that isn't supported, assumes something it doesn't say, or contradicts the course, and cite the course material for each.";
/** Whether a question asks for this check (the built-in prompt, or in the student's own words). */
export const isEvidenceRequest = (q: string) => q.trim().startsWith(EVIDENCE_PROMPT_TEXT.slice(0, 60)) || /\bcheck\b[^.?!]{0,60}\bagainst (the |my )?course\b/i.test(q);

export const MAX_EVIDENCE_BYTES = 400_000;

export interface EvidencePassage { sourceId: string; concept?: string; authority: Authority; text: string; cite?: string }

async function courseFolder(notebookId: string): Promise<FolderEntity | null> {
  const { courseOf } = await import("./study");
  return courseOf(notebookId);
}

/** Every passage of the course's Reference pages, lecturer's first. */
export async function coursePassages(courseId: string): Promise<EvidencePassage[]> {
  const { courseNotebooks, courseSources } = await import("./sources");
  const [nbs, sources] = await Promise.all([courseNotebooks(courseId), courseSources(courseId)]);
  const bySource = new Map(sources.map((s) => [s.id, s]));
  const out: EvidencePassage[] = [];
  for (const nb of nbs) {
    const sections = (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[];
    for (const s of sections) {
      if (s.deleted || !s.data.html?.body) continue;
      const tpl = document.createElement("template");
      tpl.innerHTML = s.data.html.body;
      for (const el of tpl.content.querySelectorAll<HTMLElement>("[data-source]")) {
        if (el.parentElement?.closest("[data-source]")) continue;
        const sourceId = el.getAttribute("data-source")!.split(/\s+/)[0];
        const src = bySource.get(sourceId);
        const cite = el.querySelector("figcaption, .cite")?.textContent?.trim();
        const text = htmlText(el.outerHTML).replace(/\s+/g, " ").trim();
        if (!text) continue;
        out.push({ sourceId, ...(s.data.html.concept ? { concept: s.data.html.concept } : {}), authority: src ? sourceAuthority(src.data as SourceData & { authority?: Authority }) : "course", text, ...(cite ? { cite } : {}) });
      }
    }
  }
  return out.sort((a, b) => AUTHORITY_RANK[a.authority] - AUTHORITY_RANK[b.authority]);
}

const FORMAT = [
  "## How to answer",
  "Go through the student's explanation step by step. For each step, decide whether the course evidence below supports it. Name what it assumes without saying (a property not given, a case left out).",
  LECTURER_FIRST,
  "Answer briefly in prose, then end your reply with ```padsync-evidence-check, a JSON list of",
  '{ "step": the step, quoted or described so the student can find it ("line 3: since xRy, yRx");',
  '  "status": "supported" | "unsupported" | "missing_assumption" | "contradicts_course";',
  '  "explanation": one or two sentences;',
  '  "citations": [{ "kind": "pdf" | "slide" | "recording" | "section", "label", "sourceId", "concept", "page" | "slide" | "t", "quote" }] — only sources and concepts listed below, ids copied exactly },',
  "then ``` to close. If sources disagree on a definition, add a ```padsync-source-comparison block: { \"topic\", \"default\": { \"authority\", \"says\", \"citation\" }, \"alternative\": { \"authority\", \"says\", \"citation\" }, \"difference\" }.",
].join("\n");

/** `course-evidence.md` for a check: the course's passages (or, outside a course, this notebook's pages). */
export async function courseEvidenceFile(notebookId: string): Promise<BundleFile> {
  const course = await courseFolder(notebookId);
  const lines: string[] = ["# Course evidence", ""];
  if (course) {
    lines.push(`Course: ${course.data.name}${course.data.course?.code ? ` (${course.data.course.code})` : ""}. Each passage: [source:<id>] [Authority] (concept) text — citation.`, "", FORMAT, "", "## Passages", "");
    let bytes = 0;
    for (const p of await coursePassages(course.id)) {
      const line = `- [source:${p.sourceId}] [${AUTHORITY_TAG[p.authority]}]${p.concept ? ` (${p.concept})` : ""} ${p.text}${p.cite && !p.text.includes(p.cite) ? ` — ${p.cite}` : ""}`;
      bytes += line.length + 1;
      if (bytes > MAX_EVIDENCE_BYTES) { lines.push("- … (more passages left out: too many to send)"); break; }
      lines.push(line);
    }
  } else {
    const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
    lines.push("No course sources linked — checked against this notebook only. Say so in your reply.", "", FORMAT, "", `## This notebook: ${nb?.data.title ?? ""}`, "");
    const sections = ((await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).toArray()) as SectionEntity[]).filter((s) => !s.deleted).sort((a, b) => a.data.order - b.data.order);
    for (const s of sections) {
      const text = (s.data.html ? htmlText(s.data.html.body) : s.data.blocks.map((b) => ("text" in b ? b.text : "")).join("\n")).trim();
      if (text) lines.push(`### [section:${s.id}] ${s.data.title ?? "Untitled"}`, text.slice(0, 4000), "");
    }
  }
  return { path: "course-evidence.md", mime: "text/markdown", text: lines.join("\n") };
}

// --- The findings ----------------------------------------------------------------------------------

export type EvidenceStatus = "supported" | "unsupported" | "missing_assumption" | "contradicts_course";
export interface EvidenceCitation { anchor: CitationAnchor | null; label: string; sourceId?: string; concept?: string; verified?: boolean }
export interface EvidenceFinding { step: string; status: EvidenceStatus; explanation: string; citations: EvidenceCitation[] }

export const STATUS_LABEL: Record<EvidenceStatus, string> = {
  supported: "Supported",
  unsupported: "Unsupported",
  missing_assumption: "Missing assumption",
  contradicts_course: "Contradicts course",
};

export const EVIDENCE_FENCE = "padsync-evidence-check";
const fence = (name: string) => new RegExp("\\n?```" + name + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?:\\n|$)|$)");
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : "");

/** The reply without its evidence-check block, and the findings in it (none while it's unfinished or malformed). */
export function splitEvidenceCheck(output: string): { text: string; findings: EvidenceFinding[] } {
  const m = fence(EVIDENCE_FENCE).exec(output);
  if (!m) return { text: output, findings: [] };
  const text = (output.slice(0, m.index) + output.slice(m.index + m[0].length)).trimEnd();
  let raw: unknown;
  try { raw = JSON.parse(m[1]); } catch { return { text, findings: [] }; }
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { findings?: unknown })?.findings) ? (raw as { findings: unknown[] }).findings : [];
  const findings: EvidenceFinding[] = [];
  for (const f of list.slice(0, 30)) {
    const r = (f ?? {}) as Record<string, unknown>;
    const step = str(r.step, 600);
    const status = (["supported", "unsupported", "missing_assumption", "contradicts_course"] as const).find((s) => s === r.status);
    if (!step || !status) continue;
    const citations = (Array.isArray(r.citations) ? r.citations : []).slice(0, 6).map((c): EvidenceCitation => {
      const o = (c ?? {}) as Record<string, unknown>;
      const label = str(o.label, 200) || str(o.concept, 80) || "Course material";
      return { anchor: parseAnchor({ ...o, label }), label, ...(str(o.sourceId, 120) ? { sourceId: str(o.sourceId, 120) } : {}), ...(str(o.concept, 80) ? { concept: str(o.concept, 80) } : {}) };
    });
    findings.push({ step, status, explanation: str(r.explanation, 1200), citations });
  }
  return { text, findings };
}

/** Marks each citation verified only when its source or concept was in the evidence sent. */
export function verifyCitations(findings: EvidenceFinding[], known: { sourceIds: ReadonlySet<string>; concepts: ReadonlySet<string> }): EvidenceFinding[] {
  return findings.map((f) => ({
    ...f,
    citations: f.citations.map((c) => ({ ...c, verified: (!!c.sourceId && known.sourceIds.has(c.sourceId)) || (!!c.concept && known.concepts.has(c.concept)) })),
  }));
}

/** What a check may cite: the course's source ids and concepts this device knows. */
export async function knownEvidence(notebookId: string): Promise<{ sourceIds: Set<string>; concepts: Set<string> }> {
  const course = await courseFolder(notebookId);
  const sourceIds = new Set<string>(), concepts = new Set<string>();
  if (course) {
    const { courseNotebooks, courseSources } = await import("./sources");
    for (const s of (await courseSources(course.id)) as SourceEntity[]) sourceIds.add(s.id);
    for (const nb of await courseNotebooks(course.id)) {
      for (const s of (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]) if (!s.deleted && s.data.html?.concept) concepts.add(s.data.html.concept);
    }
  }
  return { sourceIds, concepts };
}

// --- Conflicting sources (FT-029) ------------------------------------------------------------------

export interface SourceSide { authority: Authority; says: string; citation: EvidenceCitation | null }
export interface SourceComparison { topic: string; default: SourceSide; alternative: SourceSide; difference: string }

export const COMPARISON_FENCE = "padsync-source-comparison";

function side(v: unknown): SourceSide | null {
  const r = (v ?? {}) as Record<string, unknown>;
  const authority = (["lecturer", "course", "textbook", "external"] as const).find((a) => a === r.authority);
  const says = str(r.says, 800);
  if (!authority || !says) return null;
  const c = (r.citation ?? null) as Record<string, unknown> | null;
  const label = c ? str(c.label, 200) || "Source" : "";
  return { authority, says, citation: c ? { anchor: parseAnchor({ ...c, label }), label, ...(str(c.sourceId, 120) ? { sourceId: str(c.sourceId, 120) } : {}) } : null };
}

/**
 * The reply without its source-comparison block, and the comparison. Whatever the model put first,
 * the default is the side with the higher authority (the lecturer's when there is one).
 */
export function splitSourceComparison(output: string): { text: string; comparison: SourceComparison | null } {
  const m = fence(COMPARISON_FENCE).exec(output);
  if (!m) return { text: output, comparison: null };
  const text = (output.slice(0, m.index) + output.slice(m.index + m[0].length)).trimEnd();
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(m[1]) as Record<string, unknown>; } catch { return { text, comparison: null }; }
  const a = side(raw.default), b = side(raw.alternative);
  const topic = str(raw.topic, 200);
  if (!a || !b || !topic) return { text, comparison: null };
  const [first, second] = AUTHORITY_RANK[b.authority] < AUTHORITY_RANK[a.authority] ? [b, a] : [a, b];
  return { text, comparison: { topic, default: first, alternative: second, difference: str(raw.difference, 800) } };
}
