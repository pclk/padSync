import "fake-indexeddb/auto";
import { it } from "vitest";
import { dateKey, mergePlan, planActivities, type DailyActivity, type DailyInputs, type DailySessionPlan } from "@/lib/daily-session";
import { applyAttempt } from "@/lib/follow-ups";
import { pickRemoteSession, resolveSessionRestore, restoreNotice, type PresenceRow, type StudySessionData } from "@/lib/study-session";
import type { CardData, CardEntity, CardStateEntity, FolderEntity, MisconceptionCheck, StudyData, StudyEntity } from "@/lib/types";
import { rng, writeGolden } from "./write";
import { TUTOR_VARIANTS, tutorInputs } from "../fixtures/daily-tutor";

// Today (src/lib/daily-session.ts), resuming another device's session (src/lib/study-session.ts) and
// follow-up attempts (src/lib/follow-ups.ts), ported in ios/Packages/PadModel/Sources/PadModel/Today.swift.

const DAY = 86_400_000;

it("writes today goldens", async () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const r = rng(7);
  const now = Date.UTC(2026, 11, 7, 3, 0, 0);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const concepts = ["limits", "groups", "rings", "eigenvalues", "Bayes"];

  for (let k = 0; k < 30; k++) {
    const courses: FolderEntity[] = [];
    const input: DailyInputs = { courses, notebooks: {}, study: {}, conceptSections: {}, cards: [], states: new Map() };
    const nCourses = k === 0 ? 0 : 1 + Math.floor(r() * 3);
    for (let c = 0; c < nCourses; c++) {
      const id = `c${Math.floor(r() * 90)}${c}`;
      const assessments = r() < 0.5 ? [{ key: `a${c}`, title: `Midterm ${c}`, kind: "exam", start: new Date(now + Math.floor((r() * 20 - 3) * DAY)).toISOString() }, { key: `b${c}`, title: "Quiz", kind: "quiz", start: new Date(now + Math.floor(r() * 10 * DAY)).toISOString() }] : undefined;
      courses.push({ id, kind: "folder", notebookId: id, parentId: "", hlc: "", deleted: r() < 0.1 ? 1 : 0, dirty: 0, data: { name: `Course ${c}`, ...(r() < 0.9 ? { course: { code: `MA${100 + c}`, ...(assessments ? { assessments } : {}) } } : {}) } } as unknown as FolderEntity);
      const nbs = Array.from({ length: Math.floor(r() * 3) }, (_, i) => ({ id: `n${c}${Math.floor(r() * 50)}${i}` }));
      input.notebooks[id] = nbs;
      for (const nb of nbs) input.conceptSections[nb.id] = r() < 0.6 ? [{ id: `s${nb.id}a`, concept: pick(concepts) }, { id: `s${nb.id}b`, concept: pick(concepts) }] : [];
      input.study[id] = Array.from({ length: Math.floor(r() * 3) }, (_, i) => {
        const concept = concepts[(i + c) % concepts.length];
        const gaps = Array.from({ length: Math.floor(r() * 3) }, (_, g) => ({ id: `g${g}`, text: "gap", at: now - DAY, misconception: true, ...(r() < 0.4 ? { closedAt: now - 2 * DAY } : {}) }));
        const followUps: MisconceptionCheck[] = Array.from({ length: Math.floor(r() * 3) }, (_, f) => ({ id: `fu${c}${i}${f}`, gapId: "g0", gapText: "gap", correctedAt: now - Math.floor(r() * 9 * DAY), dueAt: now + Math.floor((r() - 0.6) * 4 * DAY), intervalDays: 3, status: pick(["scheduled", "ready", "passed", "dismissed"]) as MisconceptionCheck["status"], ...(r() < 0.5 ? { notebookId: "nb-x", sectionId: "sec-x" } : {}), attempts: [] }));
        const data = { concept, questions: [], gaps, conversations: [], recorded: [], followUps, updatedAt: now, ...(r() < 0.3 ? { reopened: { at: now, what: "new" } } : {}) } as StudyData;
        return { id: `st-${id}-${i}`, kind: "study", notebookId: id, parentId: "", hlc: "", deleted: r() < 0.1 ? 1 : 0, dirty: 0, data } as StudyEntity;
      });
      const owners = [id, ...nbs.map((n) => n.id)];
      for (let j = 0; j < Math.floor(r() * 6); j++) {
        const cid = `k${c}${j}`;
        const card = { id: cid, kind: "card", notebookId: pick(owners), parentId: "", hlc: "", deleted: r() < 0.1 ? 1 : 0, dirty: 0, data: { type: "basic", front: "Q", back: "A", createdAt: now - j } as CardData } as CardEntity;
        input.cards.push(card);
        if (r() < 0.6) input.states.set(`${cid}:0`, { id: `${cid}:0`, kind: "cardstate", notebookId: card.notebookId, parentId: cid, hlc: "", deleted: 0, dirty: 0, data: { due: now + Math.floor((r() - 0.5) * 4 * DAY), lastAt: now - DAY, firstAt: now - 2 * DAY, reps: 1 + Math.floor(r() * 3), lapses: 0, fsrs: {} } } as CardStateEntity);
      }
    }
    const newPerDay = [0, 2, 20][k % 3];
    const activities = planActivities(input, now, newPerDay);
    const saved: DailySessionPlan | undefined = k % 3 === 0 ? undefined : { dateKey: dateKey(now), createdAt: now - 3_600_000, activities: [
      ...activities.slice(0, 2).map((a, i) => ({ ...a, status: (i ? "skipped" : "done") as DailyActivity["status"], ...(i ? {} : { completedAt: now - 60_000 }) })),
      { ...(activities[0] ?? { id: "x", kind: "cards", courseId: "", courseCode: "", title: "t", reason: "r", estimatedMinutes: 3, target: { route: "/cards" }, status: "done" }), id: "gone", status: "done", completedAt: now - 1 } as DailyActivity,
    ] };
    cases.push({
      name: `plan-${k}`,
      input: { op: "plan", now, newPerDay, courses: courses.map((c) => ({ id: c.id, deleted: !!c.deleted, data: c.data })), notebooks: input.notebooks, conceptSections: input.conceptSections,
        study: Object.fromEntries(Object.entries(input.study).map(([id, rows]) => [id, rows.map((s) => ({ id: s.id, deleted: !!s.deleted, data: s.data }))])),
        cards: input.cards.map((c) => ({ id: c.id, notebookId: c.notebookId, deleted: !!c.deleted, data: c.data })), states: Object.fromEntries([...input.states].map(([id, s]) => [id, s.data])), saved: saved ?? null },
      output: { activities, plan: mergePlan(activities, saved, now) },
    });
  }

  // The tutoring slots (diagnostic, practice) over the shared fixture (tests/fixtures/daily-tutor.ts).
  for (const v of TUTOR_VARIANTS) {
    const { input, now: at } = tutorInputs(v);
    const activities = planActivities(input, at, 20);
    cases.push({
      name: `tutor-${v.name}`,
      input: { op: "plan", now: at, newPerDay: 20, courses: input.courses.map((c) => ({ id: c.id, deleted: !!c.deleted, data: c.data })), notebooks: input.notebooks, conceptSections: input.conceptSections,
        study: Object.fromEntries(Object.entries(input.study).map(([id, rows]) => [id, rows.map((s) => ({ id: s.id, deleted: !!s.deleted, data: s.data }))])),
        cards: input.cards.map((c) => ({ id: c.id, notebookId: c.notebookId, deleted: !!c.deleted, data: c.data })), states: Object.fromEntries([...input.states].map(([id, s]) => [id, s.data])),
        recall: input.recall ?? null, saved: null },
      output: { activities, plan: mergePlan(activities, undefined, at), schedule: activities.map((a) => [a.kind, a.conceptId ?? null]) },
    });
  }

  for (const t of [Date.UTC(2026, 0, 1, 15, 59, 59), Date.UTC(2026, 0, 1, 16, 0, 0), now]) cases.push({ name: `datekey-${t}`, input: { op: "dateKey", now: t }, output: dateKey(t) });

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

  writeGolden("today", { source: "src/lib/daily-session.ts, src/lib/study-session.ts, src/lib/follow-ups.ts" }, cases);
});
