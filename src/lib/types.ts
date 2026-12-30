import type { Block, SectionKind, SectionMargin, SpaceSize } from "./schema";

export type { Block, SectionKind, SectionMargin, SpaceSize };

// Shared data model. Everything that syncs is an Entity: a small JSON document with a
// hybrid-logical-clock stamp. Conflicts resolve per entity, last writer (highest hlc) wins.

/** The padSync payload version (see schema.ts). Kept here so code that only writes it doesn't load zod. */
export const SCHEMA_VERSION = 2;

export const PAGE_WIDTH = 1376; // iPad Pro 13" (M4) landscape width in CSS px
export const SCREEN_HEIGHT = 1032; // landscape height, used for default section sizes

export type EntityKind = "notebook" | "section" | "stroke" | "textbox" | "image" | "presence" | "folder" | "card" | "cardstate" | "source" | "study" | "mathreview" | "fold";

export interface Entity<K extends EntityKind = EntityKind, D = unknown> {
  id: string;
  kind: K;
  notebookId: string;
  /** Section id for strokes/textboxes, or the fold row's for ones on what a drop-down opened; empty otherwise. */
  parentId: string;
  data: D;
  hlc: string;
  /** 0/1 so Dexie can index it. Deleted entities are kept (soft delete) for analytics and undo. */
  deleted: 0 | 1;
  /** 1 while the local write has not been acknowledged by the server. */
  dirty: 0 | 1;
}

/** A handwriting layer (FT-037): one attempt, or corrections, on the same pages. Strokes name theirs
 *  in `StrokeData.layerId`; without one they're on DEFAULT_LAYER (src/lib/layers.ts). */
export interface InkLayer {
  id: string;
  name: string;
  kind?: "attempt" | "correction" | "notes";
  createdAt: number;
}

export interface NotebookData {
  title: string;
  description?: string;
  createdAt: number;
  /** Handwriting layers beyond the first (src/lib/layers.ts); missing: just the one. */
  layers?: InkLayer[];
  /** A course exam (FT-020/FT-023, src/lib/exams.ts): its questions, clock, grades and what to revisit. */
  exam?: ExamMeta;
  /** Set on notebooks made by AI import: the payload's hash, to warn before importing it twice. */
  source?: { importHash: string; importedAt: number; jobId?: string };
  /** The library folder it sits in; missing (or a folder that no longer exists) means the top level. */
  folderId?: string;
  /** A generated page's meta padsync-doc ("cs1231s/w05/reference"): the pipeline updates this notebook when it renders that page again. */
  doc?: string;
  /** A book read in padSync (an EPUB, or a PDF imported for reading); see src/lib/reading.ts. */
  reading?: ReadingData;
  /** The paper new pages get (src/lib/paper.ts PaperChoice: template, color, weight, size). Missing:
   *  dotted white screen-sized pages, as before. */
  paper?: { template?: string; color?: string; weight?: string; size?: string };
}

export interface ReadingData {
  format: "epub" | "pdf";
  author?: string;
  /** The AI acts as a reading companion: reading prompts, spoiler-safe context. Off: as any notebook. */
  companion: boolean;
  /** The furthest section reached (its index in notebook order). With `companion`, the AI is not
   *  shown, and is asked not to reveal, anything past it. */
  reached?: number;
  /** On the Books shelf, apart from notebooks, courses and cards. Missing: an EPUB is, a PDF isn't
   *  (PDFs read as books before the shelf existed stay where they were until moved). */
  shelf?: boolean;
  /** A small cover picture (a data: URL), taken from the EPUB at import. */
  cover?: string;
  /** When it was marked finished; cleared on "Read again". */
  finishedAt?: number;
}

/** A library folder. Folders nest through folderId, like notebooks; notebookId is the folder's own id. */
export interface FolderData {
  name: string;
  createdAt: number;
  folderId?: string;
  /** When it was archived: it and everything inside are out of the library and search. */
  archivedAt?: number;
  /** A course: its sources live in this folder on the Mac (`code`), see src/lib/sources.ts. */
  course?: CourseData;
}

/** A course concept (src/lib/pipeline.ts): the key every passage, problem and section is filed under. */
export interface CourseConcept {
  /** "C5.1": stable once approved, never renumbered. */
  id: string;
  label: string;
  parent?: string;
  /** The teaching week it is first taught in. */
  week?: number;
  /** Concepts it connects to beyond the tree: links you approved from the dialogues. */
  related?: string[];
}

export interface CourseWeek {
  n: number;
  /** Monday of the week, YYYY-MM-DD. */
  from?: string;
  label?: string;
}

export interface CourseData {
  code: string;
  /** The real paper's format, for timed mock papers (FT-023). */
  examFormat?: CourseExamFormat;
  /** The reference sheet being put together for the exam (FT-039, src/lib/reference-sheet.ts). */
  referenceSheet?: ReferenceSheetConfig;
  /** The approved concept tree (empty until the first approval). */
  concepts?: CourseConcept[];
  weeks?: CourseWeek[];
  /** Topics that left the tree when a week's were worked out again → the ones that took them over. Their ids are never used again. */
  retired?: Record<string, string[]>;
  /** How you're assessed, in your words: worked examples and practice lean towards it. */
  assessment?: string;
  /** Pipeline jobs whose results were applied (the latest few), so another device doesn't apply one twice. */
  applied?: string[];
  /**
   * What students who read a concept's section still found hard, for the Mac to write it again with
   * (course generation plan 4.1, src/lib/struggle.ts). Sent with every page job, so the rewrite stays.
   */
  writingNotes?: Record<string, { note: string; at: number; /** The job that revised the section for it: done, so not sent again. */ job?: string }>;
  /** Jobs whose revised or rewritten lesson you discarded or cancelled (the latest few): the Mac goes on from the lesson before it. */
  discarded?: string[];
  /** Suggested concept links you turned down ("C5.1>C2.3"), so they aren't suggested again. */
  linksDismissed?: string[];
  /** What the course's files spend on each concept (bridge/pipeline.ts conceptStats): its importance. */
  stats?: Record<string, { passages: number; problems: number; pastYear: number; marks: number; lecture: number; figures: number }>;
  /** Dated exams, quizzes and deadlines from the admin files: urgency (src/lib/priority.ts). */
  assessments?: { key: string; title: string; kind: string; start: string }[];
  /** Notes resting on passages that changed in a revised source (src/lib/evidence-diff.ts, FT-030). */
  evidence?: import("./evidence-types").EvidenceReviewFlag[];
}

/** Page paper patterns (src/lib/paper.ts draws them; ios/PadSync/Notebook/Paper.swift too). An app that
 *  doesn't know one shows the page blank. */
export type Template =
  | "plain" | "dots" | "grid" | "lines"
  | "dots-small" | "dots-large" | "lines-narrow" | "lines-wide" | "college" | "legal" | "handwriting"
  | "grid-small" | "grid-large" | "graph" | "isometric" | "isometric-dots"
  | "cornell" | "columns" | "checklist" | "music";

/** The page side of a padSync HTML page section (src/lib/html-page.ts). */
export interface HtmlSide {
  /** Optional source for an isolated, user-launched course activity. */
  tool?: string;
  /** Sanitised HTML of the section's body. */
  body: string;
  /** The page's stylesheet (every <style>), shared by its sections, scoped on render. */
  css: string;
  /** The concept id from data-concept; how a regenerated page finds this section again. */
  concept?: string;
  /** The page's share of the section's width, 0.3–0.8 (default 0.5); the pad takes the rest. */
  width?: number;
  /**
   * What the section's pieces are (plan 4.7): the pipeline's semantic tree, from which `body` was
   * made. The AI reads its text; a page imported from a file has none.
   */
  semantic?: import("../../bridge/page-tree").PageSemantic;
}

/** Stable lecture references supplied by the parent provenance integration. */
export interface LectureSource {
  attachmentId: string;
  name?: string;
  pages?: number[];
}

export interface SectionData {
  pdf?: import("./pdf-meta").PdfPage;
  importApplication?: { key: string; title: string; appliedAt: number };
  sources?: LectureSource[];
  order: number;
  title?: string;
  blocks: Block[];
  /** Hidden from the writer, available to the AI for grading. Markdown + LaTeX. */
  solution?: string;
  /** The solution's Reveal waits for an attempt on the page (ink or a note), or "Reveal anyway" (FT-019). */
  revealAfterAttempt?: boolean;
  /** A review worksheet's earlier attempt or correction (FT-041), hidden until you compare. */
  priorCorrection?: { cropSrc?: string; sectionRef?: { notebookId: string; sectionId: string }; note?: string };
  /** A delayed check's fresh problem (FT-027): where to record the attempt. */
  followUp?: { courseId: string; concept: string; checkId: string };
  /** An unfamiliar application of a practised concept (FT-026): the checkpoints of carrying it over, hidden like the solution. */
  transferMeta?: { conceptId: string; familiarContexts: string[]; novelDomain: string; transferCriteria: string[] };
  /** Practice written for gaps on its concept's study record (StudyData.gaps ids): offered while one is open. */
  targetGaps?: string[];
  timeLimitMinutes?: number;
  marks?: number;
  tags?: string[];
  template: Template;
  /** The paper's colour (src/lib/paper.ts PAPER_COLORS); missing: white. */
  paperColor?: string;
  /** How strongly the pattern is printed: "faint" | "bold"; missing: normal. */
  lineWeight?: string;
  /** What the section is for (AI import); styles the header. */
  kind?: SectionKind;
  /** Learning goals, shown under the title. */
  objectives?: string[];
  /** A ruled column beside the content for handwritten annotations. */
  margin?: SectionMargin;
  /** A padSync HTML page on the left, the pad on the right (html-page.ts). Blocks are empty then. */
  html?: HtmlSide;
  /** Written on while its drop-downs' lines were small (Dec 2026): it keeps them, so its ink stays put, until
   *  the iPad has moved the ink to full-height rows (RowMove.swift). */
  compactRows?: boolean;
  /** Emptied when a source it was made from was removed (src/lib/sources.ts): hidden from the
   *  notebook, kept with its ink in the course's orphan tray until put back. */
  orphaned?: { sourceId: string; sourceName: string; at: number };
  /** Its PDF was replaced by a revised one and its page didn't match with confidence (FT-034,
   *  src/lib/pdf-migration.ts): hidden from the notebook, its ink waiting in the placement tray. */
  migrationPending?: { fromPage: number; candidates: number[]; revisedDocumentId: string; at: number };
  /** Book prose (EPUB import): the chapter this section is part of, and which part of it (from 0). */
  chapter?: string;
  part?: number;
  minHeight: number;
  createdAt: number;
}

export type Tool = "pen" | "highlighter";

export interface StrokeData {
  tool: Tool;
  color: string;
  size: number;
  /** Flat array with stride STROKE_STRIDE: x, y, pressure, altitude, azimuth, t (ms since t0). */
  pts: number[];
  t0: number;
  /** "pen" | "mouse" — the input that produced the stroke. */
  input: string;
  device: string;
  /** The handwriting layer it's on (FT-037); missing: the first, "default". */
  layerId?: string;
  /** Quick pen feel (0–1) kept by strokes drawn before `pen` existed (see strokePen). */
  smoothing?: number;
  sensitivity?: number;
  /** Pen parameters the stroke was drawn with that differ from the defaults (see pen-feel.ts). */
  pen?: Partial<Record<string, number | boolean | string>>;
  /** Drawn in the iPad app: the PencilKit stroke (base64), kept so the app gets it back exactly.
   *  Its `pts` are samples along PencilKit's already smooth curve (isNativeStroke). */
  pk?: string;
  /** Where `pk` was drawn (its first point), so a move on another device can be replayed onto it. */
  pkAt?: number[];
  /** How much bigger the stroke is than `pk` drew it (its slide changed size: slide-layout.ts); missing: the same. */
  pkScale?: number;
}

export const STROKE_STRIDE = 6;

export interface TextBoxData {
  x: number;
  y: number;
  w: number;
  text: string;
  fontSize: number;
  color: string;
  /** A voice note sent from the phone (src/lib/phone-capture.ts): its recording, as a data: URL. */
  audio?: string;
}

/** A picture placed on a page like ink, under it: section-local page units. `src` is a data: URL
 *  (src/lib/page-images.ts keeps it small enough to sync). */
export interface ImageData {
  x: number;
  y: number;
  w: number;
  h: number;
  src: string;
}

export interface PresenceData {
  device: string;
  deviceKind: DeviceKind;
  sectionId: string | null;
  /** Section-local y at the top of the viewport. */
  offsetY: number;
  /** What the screen shows (src/lib/section-span.ts); checked with readView before use. */
  view?: unknown;
  at: number;
}

/** The iPad (the desk), a computer (the hub), the iPhone (the pocket; plan D7). */
export type DeviceKind = "ipad" | "desktop" | "phone";

/** A flashcard (src/lib/cards.ts). notebookId is the notebook it is for; parentId its section, or "". */
export interface CardData {
  /** Cards saved before approval was introduced were already accepted. */
  status?: "pending" | "approved" | "excluded";
  why?: string;
  warnings?: string[];
  feedback?: string;
  revisionOf?: { front: string; back: string };

  type: "basic" | "cloze";
  /** Markdown + LaTeX (inline SVG allowed). A cloze card's text, with {{c1::answer::hint}} deletions. */
  front: string;
  /** The answer; on a cloze card, optional extra shown with it. */
  back: string;
  concept?: string;
  /** The passage the card is based on, quoted exactly. */
  /** Where the card comes from: the quote, its reference, and (FT-017) where to open it. */
  source?: { quote: string; cite?: string; anchor?: import("./citation-types").CitationAnchor };
  tags?: string[];
  /** Kept, but never comes up in review. */
  suspended?: boolean;
  /** Made from a handwritten mistake (FT-018): the ink it came from and its picture. */
  mistakeRef?: MistakeRef;
  /** The AI is still drafting it (src/lib/mistake-cards.ts); not shown for approval until it's done. */
  drafting?: { jobId: string; at: number };
  createdAt: number;
}

export interface MistakeRef {
  notebookId: string;
  sectionId: string;
  strokeIds: string[];
  /** The selection, in page units. */
  box: { minX: number; minY: number; maxX: number; maxY: number };
  /** The selected ink as a JPEG data URL: the card stays legible after the page is cleaned up. */
  cropSrc: string;
  createdAt: number;
}

/** One file a course's material comes from (src/lib/sources.ts). notebookId is the course's folder. */
export type SourceClass = "video" | "readable" | "interactive" | "problem" | "admin";
export type SourceState = "new" | "changed" | "processed" | "failed" | "deleted";
/**
 * When the pipeline last read a source, and what the check against the file took out of it
 * (bridge/report.ts SourceReport; course generation plan 1.3). Older rows have only the first two.
 */
export interface ProcessedInfo {
  /** Separate PDF ranges already checked. More pages can be added later. */
  parts?: string[];
  /** Its week's topics changed since: read it again, though what it gave still counts until then. */
  stale?: true;
  fingerprint: string;
  at: number;
  units?: number;
  /** Quotes and solutions dropped because they weren't in the file as the AI gave them, with why (the first 40). */
  dropped?: string[];
  droppedCount?: number;
  /** Pages shown as pictures because the maths readings didn't agree. */
  mathsPictures?: number[];
  ocrPages?: number;
  skippedPages?: number;
}

export interface SourceData {
  name: string;
  /** Where it is in the course's folder on the Mac, e.g. "Week 5/L09 notes.pdf". */
  path: string;
  class: SourceClass;
  /** "folder": found by Update sources; Canvas and Panopto come with the pipeline. */
  origin: "folder" | "canvas" | "panopto";
  /** SHA-256 of the file as last seen. */
  fingerprint: string;
  size: number;
  modifiedAt: number;
  state: SourceState;
  /** First and last found by Update sources (ms). */
  addedAt: number;
  seenAt: number;
  /** The fingerprint the pipeline last processed, and when. */
  processed?: ProcessedInfo;
  error?: string;
  /** Whose word it is when sources disagree (FT-029; src/lib/evidence-check.ts sourceAuthority):
   *  set on the Sources page when the guess from its path is wrong. */
  authority?: "lecturer" | "course" | "textbook" | "external";
  /** The fingerprint the Mac found to be a textbook (bridge/week-book.ts): on every week it covers, never one week's file. */
  textbook?: string;
  /** You said it is a textbook, or that it isn't one: this decides over what the Mac found. */
  isBook?: boolean;
  /** You marked it supplementary: never processed, and nothing in it goes into the lessons (src/lib/supplementary.ts). */
  supplementary?: true;
}

/** The scheduler's state for one thing a card asks; id `${cardId}:${n}`, parentId the card's id. */
export interface CardStateData {
  /** When it is next due (ms). */
  due: number;
  /** Last answered (ms). */
  lastAt: number;
  /** First answered (ms): counts it against that day's new cards. */
  firstAt: number;
  reps: number;
  lapses: number;
  /** The rest of the ts-fsrs card (stability, difficulty, state, learning step…), as the library keeps it. */
  fsrs: Record<string, unknown>;
}


export const SPACE_PX: Record<SpaceSize, number> = { xs: 120, s: 240, m: 420, l: 640, xl: 900 };

export type NotebookEntity = Entity<"notebook", NotebookData>;
export type SectionEntity = Entity<"section", SectionData>;
export type StrokeEntity = Entity<"stroke", StrokeData>;
export type TextBoxEntity = Entity<"textbox", TextBoxData>;
export type ImageEntity = Entity<"image", ImageData>;
/** A `fold` row's data (docs/developer/02-data-model.md). */
export interface FoldData {
  /** Extra writing paper before a lesson block, in page units. Never folded away. */
  space?: number;
  /** Which of the page's drop-downs: its title's hash and which one of that title (foldKeys). */
  key: string;
  open: boolean;
  /** Ink under the line that stays beside it when it opens: the rest of a note that runs past the line. */
  keep?: string[];
  /** Room left above a full-width opening for such a note. */
  lead?: number;
  /** The line's y on the closed page, for ink whose line a rewrite of the page took away. */
  at?: number;
}
/** One of a page's drop-downs, opened in the page or closed again (src/lib/page-opening.ts). Its parent is the page. */
export type FoldEntity = Entity<"fold", FoldData>;
export type PresenceEntity = Entity<"presence", PresenceData>;
export type FolderEntity = Entity<"folder", FolderData>;
export type CardEntity = Entity<"card", CardData>;
export type CardStateEntity = Entity<"cardstate", CardStateData>;
export type SourceEntity = Entity<"source", SourceData>;
export type StudyEntity = Entity<"study", StudyData>;

/** Survey (the Overview), Read & Recite (the Reference), Consolidation & Review (its last section). */
export type StudyPhase = "survey" | "recite" | "review" | "problem";

/** A course concept's study record (src/lib/study.ts): notebookId is the course folder, id study-<course>-<concept>. */
export interface StudyData {
  /** Versioned answers for the current runnable activity, separate from conversations. */
  codePractice?: string;
  concept: string;
  /** Your questions, open until answered in a dialogue (or ticked off). */
  questions: { id: string; text: string; at: number; phase: StudyPhase; closedAt?: number }[];
  /** What the AI noticed you couldn't explain, or got wrong (a misconception); open until resolved. */
  gaps: { id: string; text: string; at: number; misconception?: boolean; closedAt?: number }[];
  /** Yours is the one that counts (when you said so); the AI's judgement is kept beside it. */
  satisfied?: { user?: number | null; ai?: boolean; aiAt?: number };
  interpretation?: string;
  /** What you understand now, for the next conversation. */
  summary?: string;
  /** Other concepts the conversations kept relating it to. */
  links?: string[];
  /** When each phase last had a conversation. */
  phases?: Partial<Record<StudyPhase, number>>;
  conversations: { threadId: string; notebookId: string; sectionId: string; phase: StudyPhase; turns: number; at: number }[];
  /** Chat turns already applied (job ids), so a reading is never applied twice. */
  recorded: string[];
  /** New material arrived after you'd studied it: a short catch-up dialogue. */
  reopened?: { at: number; what: string };
  /** Delayed checks on corrected misconceptions (FT-027, src/lib/follow-ups.ts). */
  followUps?: MisconceptionCheck[];
  /** Diagnostics run on this concept (FT-025, src/lib/diagnostics.ts), newest last, at most 20. */
  diagnostics?: DiagnosticSummary[];
  updatedAt: number;
}

export interface ExamMeta {
  courseId: string;
  mode: "practice" | "timed-mock";
  createdAt: number;
  startedAt?: number;
  durationMinutes?: number;
  pausedMs?: number;
  submittedAt?: number;
  permittedMaterials?: CourseExamFormat["permittedMaterials"];
  questions: { sectionId: string; conceptIds: string[]; week?: number; marks: number; rubric?: import("./method-mark-types").RubricCriterion[] }[];
  /** Per question (src/lib/method-marks.ts), once graded. */
  grades?: import("./method-mark-types").QuestionGrade[];
  summary?: { totalAwarded: number; totalMarks: number; revisit: { conceptId: string; label: string; week?: number; reason: string; notebookId?: string; sectionId?: string }[] };
}

/** How the course's real paper is set (FT-023): what a timed mock has to match. */
export interface CourseExamFormat {
  durationMinutes: number;
  questionCount: number;
  totalMarks?: number;
  sections?: { title: string; count: number; marksEach?: number }[];
  permittedMaterials: { label: string; kind: "formula-sheet" | "reference-sheet" | "notes"; notebookId?: string; contentMd?: string }[];
}

export type SheetItem =
  | { id: string; kind: "formula"; title?: string; latex: string; note?: string; source?: { notebookId: string; sectionId: string } }
  | { id: string; kind: "text"; title?: string; markdown: string; source?: { notebookId: string; sectionId: string } }
  | { id: string; kind: "figure"; title?: string; src: string; width: number; height: number; caption?: string; source?: { notebookId: string; sectionId: string } };
export interface ReferenceSheetConfig {
  courseId: string;
  title: string;
  paper: "a4" | "letter";
  orientation: "portrait" | "landscape";
  maxPages: number;
  columns: 2 | 3 | 4;
  fontSizePt: number;
  marginMm: number;
  /** Figures at this share of their natural size (auto-fit lowers it, never below a legible floor). */
  figureScale: number;
  items: SheetItem[];
}

export interface MisconceptionCheck {
  id: string;
  /** The gap (StudyData.gaps) it checks. */
  gapId: string;
  gapText: string;
  correctedAt: number;
  dueAt: number;
  intervalDays: number;
  status: "scheduled" | "ready" | "passed" | "assisted" | "failed" | "dismissed";
  /** The fresh problem, once made. */
  notebookId?: string;
  sectionId?: string;
  /** Asked for, not made yet. */
  jobId?: string;
  attempts: { at: number; independent: boolean; hintsUsed: number; revealedBeforeSubmit: boolean; outcome: "passed" | "assisted" | "failed"; note?: string }[];
}

export interface DiagnosticSummary {
  id: string;
  at: number;
  hypotheses: { id: string; label: string }[];
  diagnosedHypothesisId: string | null;
  confidence: "high" | "mixed" | "inconclusive";
  nextExercise?: { notebookId: string; sectionId?: string };
}

/** Append-only analytics log. Never updated, only inserted. */
export interface PadEvent {
  id: string;
  notebookId: string;
  sectionId: string | null;
  type: string;
  t: number;
  device: string;
  data: Record<string, unknown>;
  synced: 0 | 1;
}
