import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { exportSignal, noteFor, struggleLine, struggles } from "@/lib/struggle";
import { pipelineRequest } from "@/lib/pipeline";
import type { CourseData, FolderEntity, StudyEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Pages to improve (course generation plan 4.1, 4.2).

const course: CourseData = { code: "CS1231S", concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence", parent: "C5" }, { id: "C5.2", label: "Partitions", parent: "C5" }, { id: "C6", label: "Functions", week: 6 }] };
const study = (concept: string, gaps: { text: string; closedAt?: number; misconception?: boolean; at?: number }[]) =>
  ({ id: `s-${concept}`, kind: "study", deleted: 0, data: { concept, gaps: gaps.map((g, i) => ({ id: `g${i}`, at: g.at ?? i, ...g })), questions: [], conversations: [], recorded: [], updatedAt: 0 } }) as unknown as StudyEntity;

describe("struggle", () => {
  it("lists concepts by what their dialogues and cards say, worst first, only where pages exist", () => {
    const rows = [
      study("C5.1", [{ text: "classes overlap", misconception: true, at: 5 }, { text: "why transitive", closedAt: 9, at: 2 }]),
      study("C5.2", [{ text: "one small gap", closedAt: 1 }]),
      study("C6", [{ text: "a", at: 1 }, { text: "b", at: 2 }]),
    ];
    const recall = new Map([["C5.2", { mastery: 0.2, cards: 4 }], ["C6", { mastery: 0.1, cards: 2 }]]);
    const list = struggles(course, rows, recall, new Set([5]));
    // C5.1: 2 gaps + 1 open + 1 misconception = 4; C5.2: 1 gap + recall 0.4 below → 5; C6 has no pages.
    expect(list.map((s) => [s.concept, s.score])).toEqual([["C5.2", 5], ["C5.1", 4]]);
    expect(list[0].week).toBe(5);
    expect(struggleLine(list[0])).toBe("1 gap in dialogues · card recall 20% over 4 cards");
    expect(list[1].hard).toEqual(["thought classes overlap", "why transitive"]);
    expect(noteFor(list[1])).toBe("Students who read this section still found these hard: “thought classes overlap”; “why transitive”. Make these points clear from the sources.");
    // The export carries ids and numbers, never what a student wrote.
    const signal = exportSignal("CS1231S", list);
    expect(signal.concepts).toEqual({ "C5.2": 5, "C5.1": 4 });
    expect(JSON.stringify(signal)).not.toContain("overlap");
  });

  it("sends each concept's rewrite note with every page job, so the rewrite stays", () => {
    const folder = { id: "f", data: { name: "CS1231S", course: { ...course, writingNotes: { "C5.1": { note: "hard: overlap", at: 1 } } } } } as unknown as FolderEntity;
    expect(pipelineRequest(folder, [], "pages").notes).toEqual({ "C5.1": "hard: overlap" });
    expect(pipelineRequest({ ...folder, data: { ...folder.data, course } } as FolderEntity, [], "pages")).not.toHaveProperty("notes");
    // One a revision has already answered is in the saved lesson, and isn't sent to have it written again.
    const revised = { ...course, writingNotes: { "C5.1": { note: "hard: overlap", at: 1, job: "j" } } };
    expect(pipelineRequest({ ...folder, data: { ...folder.data, course: revised } } as FolderEntity, [], "pages")).not.toHaveProperty("notes");
  });
});
