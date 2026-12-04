// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { retrieveCourseEvidence } from "@/lib/course-retrieval";
import { saveStudy } from "@/lib/study";
import { newEntity, putEntities } from "@/lib/store";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Course evidence found for a question (FT-040): this course's passages that bear on it, cited,
// within the budget; nothing from another course.

const ref = (id: string, nb: string, concept: string, body: string) => newEntity("section", nb, "", { order: 0, title: id, blocks: [], template: "plain", createdAt: 0, html: { body, css: "", concept } }, id);

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "A", "", { name: "MA1521", createdAt: 0, course: { code: "MA1521", concepts: [{ id: "C3.1", label: "Substitution", related: ["C3.2"] }] } }, "A"),
    newEntity("folder", "B", "", { name: "PC1101", createdAt: 0, course: { code: "PC1101" } }, "B"),
    newEntity("notebook", "a", "", { title: "Week 3 Reference", createdAt: 0, folderId: "A" }, "a"),
    newEntity("notebook", "b", "", { title: "Physics", createdAt: 0, folderId: "B" }, "b"),
    ref("sub", "a", "C3.1", "<p>When substituting u = g(x) in a definite integral, change the limits of integration to g(a) and g(b).</p>"),
    ref("parts", "a", "C3.3", "<p>Integration by parts: choose u and dv.</p>"),
    ref("phys", "b", "C1.1", "<p>Change the limits of integration when substituting in a work integral.</p>"),
  ]);
  await saveStudy("A", "C3.1", (d) => ({ ...d, summary: "Understands substitution but forgets to change the limits." }));
});

describe("retrieval", () => {
  it("finds this course's passages on the question, the concept in hand first, and cites them", async () => {
    const r = await retrieveCourseEvidence("A", "why do I need to change the limits when substituting?", "C3.1");
    expect(r.passages[0]).toMatchObject({ sectionId: "sub", conceptId: "C3.1", source: "Week 3 Reference" });
    expect(r.passages.some((p) => p.sectionId === "phys")).toBe(false);
    expect(r.file!.text).toContain("## [1] sub — Week 3 Reference (C3.1)");
    expect(r.file!.text).toContain("Your understanding of C3.1");
  });

  it("stays within the budget, and finds nothing for nothing", async () => {
    const r = await retrieveCourseEvidence("A", "limits substitution", "C3.1", 600);
    expect(r.file!.text!.length).toBeLessThan(900);
    expect((await retrieveCourseEvidence("A", "quantum chromodynamics")).file).toBeNull();
  });
});
