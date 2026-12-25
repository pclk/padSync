import "fake-indexeddb/auto";
import { it } from "vitest";
import { applyAttempt } from "@/lib/follow-ups";
import { pickRemoteSession, resolveSessionRestore, restoreNotice, type PresenceRow, type StudySessionData } from "@/lib/study-session";
import type { MisconceptionCheck } from "@/lib/types";
import { rng, writeGolden } from "./write";

// Resuming another device's session (src/lib/study-session.ts) and follow-up attempts
// (src/lib/follow-ups.ts), ported in ios/Packages/PadModel/Sources/PadModel/StudySession.swift.

const DAY = 86_400_000;

it("writes study-session goldens", async () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const r = rng(7);
  const now = Date.UTC(2026, 11, 7, 3, 0, 0);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];

  // Resuming: sessions, places and chat pings from other devices.
  for (let k = 0; k < 20; k++) {
    const rows: PresenceRow[] = [];
    for (let i = 0; i < 2 + Math.floor(r() * 5); i++) {
      const device = pick(["me", "mac", "pad", "phone"]);
      const kind = pick(["session", "place", "ping"]);
      const at = now - Math.floor((r() * 14 - 1) * 3600_000);
      if (kind === "session") rows.push({ id: `session-${device}`, kind: "presence", notebookId: "nb1", parentId: "", hlc: "", deleted: r() < 0.1 ? 1 : 0, dirty: 0, data: { device, deviceKind: "session", sourceDeviceKind: "desktop", notebookId: pick(["nb1", "nb2", ""]), sectionId: "s1", offsetY: 120, chatThreadId: "t1", at } as never });
      else if (kind === "place") rows.push({ id: `${device}-place${i}`, kind: "presence", notebookId: pick(["nb1", "nb2", ""]), parentId: "", hlc: "", deleted: 0, dirty: 0, data: { device, deviceKind: pick(["ipad", "desktop", "chat"]), ...(r() < 0.8 ? { sectionId: r() < 0.2 ? null : "s2" } : {}), ...(r() < 0.5 ? { offsetY: 40 } : {}), at } });
      else rows.push({ id: `chatping-${device}`, kind: "presence", notebookId: pick(["nb1", "nb2"]), parentId: "", hlc: "", deleted: 0, dirty: 0, data: { device, deviceKind: "chat", chatThreadId: "t9", at } });
    }
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    cases.push({ name: `remote-${k}`, input: { op: "remote", now, me: "me", rows: rows.map((x) => ({ id: x.id, notebookId: x.notebookId, deleted: !!x.deleted, data: x.data })) }, output: pickRemoteSession(rows, "me", now) });
  }

  for (let k = 0; k < 16; k++) {
    const s: StudySessionData = { device: "mac", deviceKind: "session", sourceDeviceKind: "desktop", notebookId: "nb1", sectionId: pick(["s1", "s9", null]), offsetY: 300, chatThreadId: pick(["t1", null]), lecture: r() < 0.5 ? { module: "m", id: "l1", t: 42, ...(r() < 0.5 ? { title: "Week 3" } : {}) } : null, selectedPassage: r() < 0.5 ? { sectionId: pick(["s1", "s9"]), ids: ["a"], box: { minX: 0, minY: 0, maxX: 1, maxY: 1 } } : null, at: now };
    const facts = { notebook: r() < 0.85, sections: pick([["s1", "s2"], [], ["s2"]]), chat: r() < 0.5, lecture: r() < 0.5 };
    const restore = await resolveSessionRestore(s, {
      notebook: async (id) => (facts.notebook ? ({ id, deleted: 0 } as never) : null),
      sections: async () => facts.sections.map((id) => ({ id }) as never),
      chatExists: async () => facts.chat,
      lectureReachable: async () => facts.lecture,
    });
    cases.push({ name: `restore-${k}`, input: { op: "restore", session: s, facts }, output: { restore, notice: restoreNotice(restore) } });
  }

  for (let k = 0; k < 12; k++) {
    const check: MisconceptionCheck = { id: `fu-g1-${k}`, gapId: "g1", gapText: "sign error", correctedAt: now - 5 * DAY, dueAt: now, intervalDays: pick([3, 14]), status: "ready", attempts: [] };
    const a = { at: now + k, hintsUsed: pick([0, 0, 1, 2]), revealedBeforeSubmit: r() < 0.3, solved: r() < 0.6, ...(r() < 0.3 ? { note: "close" } : {}) };
    cases.push({ name: `attempt-${k}`, input: { op: "attempt", check, attempt: a }, output: applyAttempt(check, a) });
  }

  writeGolden("study-session", { source: "src/lib/study-session.ts, src/lib/follow-ups.ts" }, cases);
});
