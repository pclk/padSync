import { db, deviceId } from "./db";
import { FOCUS_PREFIX } from "./chat-handoff";
import { putEntities } from "./store";
import type { Box } from "@/ink/geometry";
import type { Entity, NotebookEntity, SectionEntity } from "./types";

// Resuming a study session on another device (FT-021): each device keeps a synced
// `session-<device>` row (kind "presence", deviceKind "session", so nothing reading the iPad's place
// takes it for one) with where it is in its study — the notebook, section and offset, the chat open
// beside it, the lecture and time it was playing, the passage selected. Another signed-in device
// offers to resume it, restores every part it can, and names the parts it can't (a lecture the Mac
// bridge can't serve, a chat since deleted) without giving up the rest.

export interface StudySessionData {
  device: string;
  deviceKind: "session";
  sourceDeviceKind: "ipad" | "desktop" | "phone";
  notebookId: string;
  sectionId: string | null;
  offsetY: number;
  chatThreadId?: string | null;
  lecture?: { module: string; id: string; t: number; title?: string } | null;
  selectedPassage?: { sectionId: string; ids: string[]; box: Box } | null;
  at: number;
}
export type StudySessionEntity = Entity<"presence", StudySessionData>;

export const SESSION_PREFIX = "session-";
/** A session older than this isn't offered: it's not "mid-session" any more. */
export const RESUME_WINDOW_MS = 12 * 3600_000;
/** A device's clock a little ahead isn't a reason to hide its session. */
const SKEW_MS = 5 * 60_000;

let pending: { data: StudySessionData; timer: ReturnType<typeof setTimeout> } | null = null;

/** Records this device's place in its study, at most every couple of seconds (the last call wins). */
export function publishStudySession(data: Omit<StudySessionData, "device" | "deviceKind" | "at">, delayMs = 2000) {
  const full: StudySessionData = { ...data, device: deviceId(), deviceKind: "session", at: Date.now() };
  if (pending) { pending.data = full; return; }
  pending = { data: full, timer: setTimeout(() => void flushStudySession(), delayMs) };
}

/** Writes the waiting session now (the page is hiding, say). */
export async function flushStudySession() {
  const p = pending;
  pending = null;
  if (!p) return;
  clearTimeout(p.timer);
  const id = SESSION_PREFIX + deviceId();
  const prev = await db.entities.get(id);
  await putEntities([{ id, kind: "presence", notebookId: p.data.notebookId, parentId: "", data: p.data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]);
}

/**
 * The newest session another device left, within the window: its own session row, else (an iPad
 * app, which reports only where it is) its place in its presence row.
 */
export async function latestRemoteSession(now = Date.now()): Promise<StudySessionData | null> {
  const rows = (await db.entities.where("kind").equals("presence").toArray()) as PresenceRow[];
  return pickRemoteSession(rows, deviceId(), now);
}

/** A presence row of any sort: a place (PresenceData), a chat hand-off or a session. */
export type PresenceRow = Entity<"presence", { device?: string; deviceKind?: string; notebookId?: string; sectionId?: string | null; offsetY?: number; at?: number; chatThreadId?: string }>;

/** The newest session another device left (pure; ported in PadModel's StudySession.swift). */
export function pickRemoteSession(rows: PresenceRow[], me: string, now: number): StudySessionData | null {
  const fresh = (at?: number) => typeof at === "number" && at <= now + SKEW_MS && now - at < RESUME_WINDOW_MS;
  const sessions: StudySessionData[] = [];
  for (const r of rows) {
    const d = r.data;
    if (r.deleted || d.device === me || !fresh(d.at)) continue;
    if (r.id.startsWith(SESSION_PREFIX) && d.deviceKind === "session" && d.notebookId) sessions.push(d as unknown as StudySessionData);
    else if ((d.deviceKind === "ipad" || d.deviceKind === "desktop") && r.notebookId && d.sectionId !== undefined) {
      // A place without a session row: notebook, section and offset, and the chat it pinged.
      const ping = rows.find((x) => x.id === `chatping-${d.device}` && !x.deleted && x.notebookId === r.notebookId);
      sessions.push({ device: d.device!, deviceKind: "session", sourceDeviceKind: d.deviceKind, notebookId: r.notebookId, sectionId: d.sectionId ?? null, offsetY: d.offsetY ?? 0, chatThreadId: ping?.data.chatThreadId ?? null, at: d.at! });
    }
  }
  return sessions.sort((a, b) => b.at - a.at)[0] ?? null;
}

/** The chat this device's panel shows on `notebookId` (chat-handoff's focus row), if any. */
export async function localChatThread(notebookId: string): Promise<string | null> {
  const row = await db.entities.get(FOCUS_PREFIX + deviceId());
  return row && !row.deleted && row.notebookId === notebookId ? ((row.data as { chatThreadId?: string }).chatThreadId ?? null) : null;
}

export type SessionPart = "notebook" | "section" | "chat" | "lecture" | "passage";

export interface SessionRestore {
  /** Where to open: null when the notebook itself is gone (stay in the Library). */
  notebookId: string | null;
  sectionId: string | null;
  offsetY: number;
  chatThreadId: string | null;
  lecture: StudySessionData["lecture"];
  passage: StudySessionData["selectedPassage"];
  /** What couldn't be restored, in words for the notice. */
  missing: { part: SessionPart; reason: string }[];
}

/** What this device can check: whether each part of a session is there. */
export interface SessionLookups {
  notebook(id: string): Promise<NotebookEntity | null>;
  sections(notebookId: string): Promise<SectionEntity[]>;
  chatExists(threadId: string): Promise<boolean>;
  lectureReachable(lecture: NonNullable<StudySessionData["lecture"]>): Promise<boolean>;
}

/** Works out a session's restore: every part that's there, and what isn't, never all or nothing. */
export async function resolveSessionRestore(s: StudySessionData, look: SessionLookups): Promise<SessionRestore> {
  const missing: SessionRestore["missing"] = [];
  const nb = await look.notebook(s.notebookId);
  if (!nb || nb.deleted) {
    return { notebookId: null, sectionId: null, offsetY: 0, chatThreadId: null, lecture: null, passage: null, missing: [{ part: "notebook", reason: "the notebook was deleted" }] };
  }
  const live = await look.sections(s.notebookId);
  let sectionId = s.sectionId, offsetY = s.offsetY;
  if (sectionId && !live.some((x) => x.id === sectionId)) {
    missing.push({ part: "section", reason: "that page was deleted; opened at the first page" });
    sectionId = live[0]?.id ?? null;
    offsetY = 0;
  }
  let chatThreadId = s.chatThreadId ?? null;
  if (chatThreadId && !(await look.chatExists(chatThreadId).catch(() => false))) {
    missing.push({ part: "chat", reason: "the chat isn't available here (deleted, or offline)" });
    chatThreadId = null;
  }
  let lecture = s.lecture ?? null;
  if (lecture && !(await look.lectureReachable(lecture).catch(() => false))) {
    missing.push({ part: "lecture", reason: `the lecture recording${lecture.title ? ` "${lecture.title}"` : ""} isn't reachable from this device` });
    lecture = null;
  }
  let passage = s.selectedPassage ?? null;
  if (passage && !live.some((x) => x.id === passage!.sectionId)) {
    missing.push({ part: "passage", reason: "the selected passage's page was deleted" });
    passage = null;
  }
  return { notebookId: s.notebookId, sectionId, offsetY, chatThreadId, lecture, passage, missing };
}

/** One line for the notice: what came back, and what didn't. */
export function restoreNotice(r: SessionRestore): string | null {
  if (!r.missing.length) return null;
  const back = [r.notebookId && "notebook", r.chatThreadId && "chat", r.lecture && "lecture", r.passage && "passage"].filter(Boolean).join(", ");
  return `${r.missing.map((m) => m.reason[0].toUpperCase() + m.reason.slice(1)).join(". ")}.${back ? ` Restored: ${back}.` : ""}`;
}

// The restore, carried from the Library to the notebook it opens (this tab only).
const RESTORE_KEY = "padsync.resume";
export function stashRestore(r: SessionRestore) {
  try { sessionStorage.setItem(RESTORE_KEY, JSON.stringify(r)); } catch { /* no storage: the position alone */ }
}
export function takeRestore(notebookId: string): SessionRestore | null {
  try {
    const raw = sessionStorage.getItem(RESTORE_KEY);
    if (!raw) return null;
    const r = JSON.parse(raw) as SessionRestore;
    if (r.notebookId !== notebookId) return null;
    sessionStorage.removeItem(RESTORE_KEY);
    return r;
  } catch {
    return null;
  }
}

/** Fired on `window` to bring a restored session's chat, lecture and passage into view. */
export const RESUME_EVENT = "padsync:resume-session";
export type ResumeDetail = Pick<SessionRestore, "chatThreadId" | "lecture" | "passage">;
