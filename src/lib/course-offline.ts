import { db, getMeta, setMeta } from "./db";
import { nativeStore, type NativeStore } from "./native-store";
import { downloadPdf, storedPdfs } from "./pdf";
import { onShelf } from "./reading";
import type { Entity, FolderEntity, NotebookEntity, SectionEntity } from "./types";

// A course downloaded for offline study (FT-015), on this device only: its notebooks, pages,
// cards and the PDFs its pages are drawn on. Readiness is worked out from what this device holds
// (rows in its store, PDFs in its cache — the app's own folder in the iPad app), so a PDF added to
// the course after the download, or one a download couldn't get, shows as missing by name. Nothing
// here syncs: downloaded on the iPad isn't downloaded on the Mac.

export type OfflineStatus = "not_downloaded" | "downloading" | "partial" | "ready";

export interface MissingPdf {
  documentId: string;
  name: string;
  notebookId: string;
  notebookTitle: string;
  /** Why the last download didn't get it, when it tried. */
  reason?: string;
}

export interface CourseReadiness {
  courseId: string;
  status: OfflineStatus;
  notebooksTotal: number;
  notebooksReady: number;
  pdfsTotal: number;
  pdfsReady: number;
  missingPdfs: MissingPdf[];
  cardsTotal: number;
  /** Cards whose review state is here too (a new card has none until first reviewed). */
  cardsReady: number;
  lastCheckedAt: number;
  /** When the last download finished. */
  downloadedAt?: number;
}

/** Where PDFs live on this device: the browser's cache, or the iPad app's folder. */
export interface PdfStoreAdapter {
  has(ids: string[]): Promise<Set<string>>;
  fetch(id: string, signal?: AbortSignal): Promise<void>;
}

/** Rows of a kind, from the store this device's screens read (the app's in the iPad app). */
export interface RowSource {
  rows(kind: Entity["kind"]): Promise<Entity[]>;
}

interface DownloadRecord {
  state: "downloading" | "done";
  startedAt: number;
  downloadedAt?: number;
  /** PDFs the last download couldn't get, and why. */
  failures?: Record<string, string>;
}

const recordKey = (courseId: string) => `course-offline:${courseId}`;

export function webPdfs(): PdfStoreAdapter {
  return { has: storedPdfs, fetch: async (id, signal) => void (await downloadPdf(id, signal)) };
}

/** The app keeps PDFs itself (bridge version 6): the web view never holds their bytes. */
export function nativePdfs(store: NativeStore): PdfStoreAdapter {
  return {
    has: async (ids) => new Set(await store.pdfStatus!(ids)),
    fetch: (id, signal) => store.prefetchPdf!(id, signal),
  };
}

export function defaultPdfs(): PdfStoreAdapter {
  const store = nativeStore();
  return store && store.version >= 6 && store.pdfStatus && store.prefetchPdf ? nativePdfs(store) : webPdfs();
}

export function defaultRows(): RowSource {
  const store = nativeStore();
  if (store && store.version >= 3) return { rows: (kind) => store.list(undefined, { kind }) };
  return { rows: (kind) => db.entities.where("kind").equals(kind).toArray() };
}

/** The course's notebooks (in its folder or one inside it; never books on the shelf), their pages, and their cards. */
async function courseContents(courseId: string, source: RowSource) {
  const [folders, notebooks] = await Promise.all([source.rows("folder"), source.rows("notebook")]);
  const parent = new Map((folders.filter((f) => !f.deleted) as FolderEntity[]).map((f) => [f.id, f.data.folderId ?? ""]));
  const inside = (id: string | undefined) => {
    for (const seen = new Set<string>(); id && !seen.has(id); id = parent.get(id)) {
      if (id === courseId) return true;
      seen.add(id);
    }
    return false;
  };
  const nbs = (notebooks.filter((n) => !n.deleted) as NotebookEntity[]).filter((n) => !onShelf(n.data) && inside(n.data.folderId));
  const ids = new Set(nbs.map((n) => n.id));
  const [sections, cards, states] = await Promise.all([source.rows("section"), source.rows("card"), source.rows("cardstate")]);
  const inCourse = (r: Entity) => !r.deleted && (ids.has(r.notebookId) || r.notebookId === courseId);
  return {
    notebooks: nbs,
    sections: (sections as SectionEntity[]).filter((s) => !s.deleted && ids.has(s.notebookId) && !s.data.orphaned),
    cards: cards.filter(inCourse),
    states: states.filter(inCourse),
  };
}

/** The PDFs the course's pages are drawn on, each once, with the first notebook that uses it. */
function coursePdfs(notebooks: NotebookEntity[], sections: SectionEntity[]): Omit<MissingPdf, "reason">[] {
  const titles = new Map(notebooks.map((n) => [n.id, n.data.title]));
  const seen = new Map<string, Omit<MissingPdf, "reason">>();
  for (const s of sections) {
    const pdf = s.data.pdf;
    if (!pdf || seen.has(pdf.documentId)) continue;
    seen.set(pdf.documentId, { documentId: pdf.documentId, name: pdf.name, notebookId: s.notebookId, notebookTitle: titles.get(s.notebookId) ?? "Untitled" });
  }
  return [...seen.values()].sort((a, b) => a.notebookTitle.localeCompare(b.notebookTitle) || a.name.localeCompare(b.name));
}

/** What this device holds of the course now. */
export async function inspectCourseReadiness(courseId: string, o: { pdfs?: PdfStoreAdapter; rows?: RowSource; now?: () => number } = {}): Promise<CourseReadiness> {
  const pdfs = o.pdfs ?? defaultPdfs(), source = o.rows ?? defaultRows();
  const [c, record] = await Promise.all([courseContents(courseId, source), getMeta<DownloadRecord>(recordKey(courseId))]);
  const all = coursePdfs(c.notebooks, c.sections);
  const have = all.length ? await pdfs.has(all.map((p) => p.documentId)) : new Set<string>();
  const missingPdfs = all.filter((p) => !have.has(p.documentId)).map((p) => {
    const reason = record?.failures?.[p.documentId] ?? (p.documentId.startsWith("local-") ? "Kept on another device only" : undefined);
    return reason ? { ...p, reason } : p;
  });
  const withPages = new Set(c.sections.map((s) => s.notebookId));
  const stateIds = new Set(c.states.map((s) => s.parentId));
  const status: OfflineStatus = !record ? "not_downloaded" : record.state === "downloading" ? "downloading" : missingPdfs.length ? "partial" : "ready";
  return {
    courseId, status,
    notebooksTotal: c.notebooks.length,
    // A notebook is here when its pages are (an empty one has nothing to wait for).
    notebooksReady: c.notebooks.filter((n) => withPages.has(n.id) || !c.sections.length).length,
    pdfsTotal: all.length, pdfsReady: all.length - missingPdfs.length, missingPdfs,
    cardsTotal: c.cards.length, cardsReady: c.cards.filter((card) => stateIds.has(card.id)).length,
    lastCheckedAt: (o.now ?? Date.now)(),
    ...(record?.downloadedAt ? { downloadedAt: record.downloadedAt } : {}),
  };
}

export interface DownloadProgress { done: number; total: number; current?: string }

const isQuota = (e: unknown) => e instanceof DOMException ? e.name === "QuotaExceededError" : /quota|no space|disk.*full/i.test(String((e as Error)?.message ?? e));

/**
 * Downloads what the course needs on this device: rows first (`sync`, best effort), then each PDF
 * not here yet, one at a time. Cancelling keeps what's done; a PDF that fails is skipped and named
 * (with why) in the readiness; storage running out stops the rest, named as such. Retrying fetches
 * only what's still missing.
 */
export async function downloadCourseOffline(courseId: string, o: { pdfs?: PdfStoreAdapter; rows?: RowSource; sync?: () => Promise<unknown>; signal?: AbortSignal; onProgress?: (p: DownloadProgress) => void; now?: () => number } = {}): Promise<CourseReadiness> {
  const now = o.now ?? Date.now;
  const pdfs = o.pdfs ?? defaultPdfs();
  const previous = await getMeta<DownloadRecord>(recordKey(courseId));
  await setMeta(recordKey(courseId), { ...previous, state: "downloading", startedAt: now() } satisfies DownloadRecord);
  const failures: Record<string, string> = {};
  try {
    await o.sync?.().catch(() => {});
    const before = await inspectCourseReadiness(courseId, { ...o, pdfs });
    const todo = before.missingPdfs.filter((p) => !p.documentId.startsWith("local-"));
    for (const p of before.missingPdfs) if (p.documentId.startsWith("local-")) failures[p.documentId] = "Kept on another device only";
    let done = 0;
    o.onProgress?.({ done, total: todo.length });
    for (const [i, p] of todo.entries()) {
      if (o.signal?.aborted) break;
      o.onProgress?.({ done, total: todo.length, current: p.name });
      try {
        await pdfs.fetch(p.documentId, o.signal);
        done++;
      } catch (e) {
        if (o.signal?.aborted) break;
        if (isQuota(e)) {
          for (const rest of todo.slice(i)) failures[rest.documentId] = "This device's storage is full";
          break;
        }
        failures[p.documentId] = (e as Error)?.message || "Download failed";
      }
      o.onProgress?.({ done, total: todo.length });
    }
  } finally {
    await setMeta(recordKey(courseId), { state: "done", startedAt: previous?.startedAt ?? now(), downloadedAt: now(), failures } satisfies DownloadRecord);
  }
  return inspectCourseReadiness(courseId, { ...o, pdfs });
}

/** Forgets that the course was downloaded here (its PDFs stay cached until evicted). */
export async function forgetCourseOffline(courseId: string) {
  await db.meta.delete(recordKey(courseId));
}
