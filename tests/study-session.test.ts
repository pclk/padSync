import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, deviceId } from "@/lib/db";
import { createNotebook, liveSections, putEntities, setDeleted } from "@/lib/store";
import { flushStudySession, latestRemoteSession, publishStudySession, resolveSessionRestore, restoreNotice, SESSION_PREFIX, stashRestore, takeRestore, type SessionLookups, type StudySessionData } from "@/lib/study-session";
import type { NotebookEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// FT-021: what another device was studying, resumed here: every part that's available, and the
// missing ones named without losing the rest.

const store = new Map<string, string>();
beforeEach(async () => {
  await db.entities.clear();
  store.clear();
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
});

const lookups = (o: Partial<SessionLookups> = {}): SessionLookups => ({
  notebook: async (id) => ((await db.entities.get(id)) as NotebookEntity | undefined) ?? null,
  sections: (id) => liveSections(id),
  chatExists: async () => true,
  lectureReachable: async () => true,
  ...o,
});

async function ipadSession(): Promise<StudySessionData> {
  const nb = await createNotebook("Week 5", [{ blocks: [], template: "dots", minHeight: 900 }, { blocks: [], template: "dots", minHeight: 900 }]);
  const [, second] = await liveSections(nb);
  return { device: "ipad-1", deviceKind: "session", sourceDeviceKind: "ipad", notebookId: nb, sectionId: second.id, offsetY: 340, chatThreadId: "chat_abc",
    lecture: { module: "CS1231S", id: "l05", t: 612, title: "Lecture 5" }, selectedPassage: { sectionId: second.id, ids: ["s1", "s2"], box: { minX: 10, minY: 20, maxX: 300, maxY: 120 } }, at: Date.now() };
}

describe("resuming a study session", () => {
  it("restores the notebook, page, chat, lecture and passage when all are here", async () => {
    const s = await ipadSession();
    const r = await resolveSessionRestore(s, lookups());
    expect(r).toEqual({ notebookId: s.notebookId, sectionId: s.sectionId, offsetY: 340, chatThreadId: "chat_abc", lecture: s.lecture, passage: s.selectedPassage, missing: [] });
    expect(restoreNotice(r)).toBeNull();
  });

  it("names a lecture this device can't reach and a deleted chat, and restores the rest", async () => {
    const s = await ipadSession();
    const r = await resolveSessionRestore(s, lookups({ lectureReachable: async () => false, chatExists: async () => { throw new Error("Thread not found"); } }));
    expect(r.notebookId).toBe(s.notebookId);
    expect(r.sectionId).toBe(s.sectionId);
    expect(r.passage).toEqual(s.selectedPassage);
    expect(r.lecture).toBeNull();
    expect(r.chatThreadId).toBeNull();
    expect(r.missing.map((m) => m.part)).toEqual(["chat", "lecture"]);
    expect(restoreNotice(r)).toMatch(/lecture recording "Lecture 5" isn't reachable.*Restored: notebook, passage\./);
  });

  it("opens at the first page when the page was deleted, and stays in the Library when the notebook was", async () => {
    const s = await ipadSession();
    await setDeleted([s.sectionId!], true);
    const r = await resolveSessionRestore(s, lookups());
    const [first] = await liveSections(s.notebookId);
    expect([r.sectionId, r.offsetY, r.passage]).toEqual([first.id, 0, null]);
    expect(r.missing.map((m) => m.part)).toEqual(["section", "passage"]);
    await setDeleted([s.notebookId], true);
    expect((await resolveSessionRestore(s, lookups())).notebookId).toBeNull();
  });

  it("finds the newest session another device left, or an iPad's place, never its own", async () => {
    const s = await ipadSession();
    publishStudySession({ sourceDeviceKind: "desktop", notebookId: s.notebookId, sectionId: s.sectionId, offsetY: 5 }, 0);
    await flushStudySession();
    expect((await db.entities.get(SESSION_PREFIX + deviceId()))?.data).toMatchObject({ deviceKind: "session", offsetY: 5 });
    expect(await latestRemoteSession()).toBeNull(); // only this device's
    // An iPad app reporting only its place (and the chat it asked in).
    await putEntities([
      { id: "presence-ipad-1", kind: "presence", notebookId: s.notebookId, parentId: "", data: { device: "ipad-1", deviceKind: "ipad", sectionId: s.sectionId, offsetY: 120, at: Date.now() }, hlc: "", deleted: 0, dirty: 0 },
      { id: "chatping-ipad-1", kind: "presence", notebookId: s.notebookId, parentId: "", data: { device: "ipad-1", deviceKind: "chat", chatThreadId: "chat_from_ipad", at: Date.now() }, hlc: "", deleted: 0, dirty: 0 },
    ]);
    expect(await latestRemoteSession()).toMatchObject({ device: "ipad-1", sourceDeviceKind: "ipad", sectionId: s.sectionId, offsetY: 120, chatThreadId: "chat_from_ipad" });
    // A session row from a Mac, newer.
    await putEntities([{ id: "session-mac-2", kind: "presence", notebookId: s.notebookId, parentId: "", data: { ...s, device: "mac-2", sourceDeviceKind: "desktop", at: Date.now() + 1000 }, hlc: "", deleted: 0, dirty: 0 }]);
    expect((await latestRemoteSession())?.device).toBe("mac-2");
    // Older than the window: not offered.
    expect(await latestRemoteSession(Date.now() + 13 * 3600_000)).toBeNull();
  });

  it("carries the restore to the notebook it opens, once", async () => {
    const s = await ipadSession();
    const r = await resolveSessionRestore(s, lookups());
    stashRestore(r);
    expect(takeRestore("another")).toBeNull();
    expect(takeRestore(s.notebookId)).toEqual(r);
    expect(takeRestore(s.notebookId)).toBeNull();
  });
});
