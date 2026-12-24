import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { listSectionHistory, previewSnapshotAt, restorableAt, restoreVersions, unrestore, type Version } from "@/lib/history";
import { MAX_REVISIONS_PER_ENTITY as LOCAL_MAX, pruneRevisions, REVISION_RETENTION_MS as LOCAL_RETENTION } from "@/lib/revisions";
import { newEntity, putEntities, setDeleted, updateData } from "@/lib/store";
import { foldRowId, PageOpening } from "@/lib/page-opening";
import type { Entity, StrokeData, TextBoxData } from "@/lib/types";
import { LESSON, pages } from "./helpers/opening";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Page history (FT-014) in the browser: earlier versions kept in db.revisions, bounded, and a
// selective restore (tests/worker-history.test.ts covers the room's side) that brings back exactly the chosen
// rows — same id, data as then, live, a new stamp — and leaves later, unrelated edits alone.

// --- The browser --------------------------------------------------------------------------------

const stroke = (id: string, x: number): Entity<"stroke", StrokeData> =>
  newEntity("stroke", "nb", "s1", { tool: "pen", color: "#111", size: 2, pts: [x, 10, 0.5, 1, 1, 0, x + 50, 60, 0.5, 1, 1, 8], t0: 0, input: "pen", device: "dev1" }, id);
const note = (text: string) => newEntity("textbox", "nb", "s1", { x: 100, y: 200, w: 300, text, fontSize: 18, color: "#111" } satisfies TextBoxData, "c");
const noRoom = async () => null;
const T0 = 1_780_000_000_000;
const hlc = (ms: number, n = 0, dev = "dev1") => `${String(ms).padStart(13, "0")}-${String(n).padStart(4, "0")}-${dev}`;

beforeEach(async () => {
  await db.entities.clear();
  await db.revisions.clear();
});

describe("restoring from a page's history", () => {
  it("brings back an erased stroke and leaves later, unrelated edits alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      await putEntities([newEntity("section", "nb", "", { order: 0, blocks: [], template: "plain", createdAt: 0 }, "s1"), stroke("a", 100), note("first")]);
      const aBefore = (await db.entities.get("a"))!;
      vi.setSystemTime(T0 + 60_000);
      await setDeleted(["a"], true); // erase A
      vi.setSystemTime(T0 + 120_000);
      await putEntities([stroke("b", 400)]); // B: added after
      await updateData<TextBoxData>("c", (d) => ({ ...d, text: "edited later" })); // C: edited after
      const bBefore = (await db.entities.get("b"))!, cBefore = (await db.entities.get("c"))!;

      const h = await listSectionHistory("nb", "s1", noRoom);
      expect(h.moments).toEqual([T0, T0 + 60_000, T0 + 120_000]);
      // At the start A was there, the note said "first", B didn't exist yet.
      const then = previewSnapshotAt(h, T0);
      expect(then.strokes.map((s) => s.id)).toEqual(["a"]);
      expect(then.textboxes.map((t) => t.data.text)).toEqual(["first"]);
      const items = restorableAt(h, T0);
      expect(items.map((i) => [i.id, i.change])).toEqual([["c", "changed"], ["a", "deleted"]]);

      vi.setSystemTime(T0 + 180_000);
      const { restored, before } = await restoreVersions([items.find((i) => i.id === "a")!.version]);
      const a = (await db.entities.get("a"))!;
      expect(restored.map((r) => r.id)).toEqual(["a"]);
      expect(a.deleted).toBe(0);
      expect(a.data).toEqual(aBefore.data); // its own id and geometry
      expect(a.hlc > before[0].hlc).toBe(true); // a new stamp, after the erase
      expect(a.dirty).toBe(1); // goes out with the next sync
      // B and C exactly as they were.
      expect(await db.entities.get("b")).toEqual(bBefore);
      expect(await db.entities.get("c")).toEqual(cBefore);

      // Undo takes it back: erased again, still nothing else touched.
      await unrestore(before, ["a"]);
      expect((await db.entities.get("a"))!.deleted).toBe(1);
      expect(await db.entities.get("b")).toEqual(bBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores a row this device never had, from the room's history", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      await putEntities([newEntity("section", "nb", "", { order: 0, blocks: [], template: "plain", createdAt: 0 }, "s1")]);
      // The room's tombstone is stamped ahead of this device's clock (another device's clock runs fast).
      const fromRoom = async (): Promise<Version[]> => [
        { id: "z", kind: "stroke", notebookId: "nb", parentId: "s1", data: stroke("z", 5).data, hlc: hlc(T0 - 1000, 0, "fast"), deleted: 0 },
        { id: "z", kind: "stroke", notebookId: "nb", parentId: "s1", data: stroke("z", 5).data, hlc: hlc(T0 + 900_000, 0, "fast"), deleted: 1 },
      ];
      const h = await listSectionHistory("nb", "s1", fromRoom);
      const items = restorableAt(h, T0 - 1000);
      expect(items.map((i) => [i.id, i.change])).toEqual([["z", "deleted"]]);
      await restoreVersions([items[0].version]);
      const z = (await db.entities.get("z"))!;
      expect(z).toMatchObject({ deleted: 0, parentId: "s1", dirty: 1 });
      expect(z.hlc > hlc(T0 + 900_000, 0, "fast")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("brings back a deleted page without reviving ink erased before it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      await putEntities([newEntity("section", "nb", "", { order: 0, blocks: [], template: "plain", createdAt: 0, title: "Q1" }, "s1"), stroke("a", 1), stroke("e", 2)]);
      vi.setSystemTime(T0 + 10_000);
      await setDeleted(["e"], true); // erased on purpose
      vi.setSystemTime(T0 + 20_000);
      await setDeleted(["s1"], true); // the page deleted
      const page = (await db.entities.get("s1"))!;
      await restoreVersions([{ ...page, deleted: 0 } as Version]);
      expect((await db.entities.get("s1"))!.deleted).toBe(0);
      expect((await db.entities.get("e"))!.deleted).toBe(1);
      expect((await db.entities.get("a"))!.deleted).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the browser's kept versions are bounded", () => {
  it("coalesces a burst, caps each row and forgets old versions", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      await putEntities([note("v0")]);
      // Typing: many saves in a few seconds keep one earlier version.
      for (let i = 1; i <= 10; i++) { vi.setSystemTime(T0 + i * 200); await updateData<TextBoxData>("c", (d) => ({ ...d, text: `v${i}` })); }
      expect(await db.revisions.count()).toBe(1);
      expect((await db.revisions.toArray())[0].data).toMatchObject({ text: "v0" });
      // Edits far apart: each kept, up to the cap.
      for (let i = 0; i < LOCAL_MAX + 5; i++) { vi.setSystemTime(T0 + 10_000 + i * 6_000); await updateData<TextBoxData>("c", (d) => ({ ...d, text: `w${i}` })); }
      expect(await db.revisions.count()).toBe(LOCAL_MAX);
      // New ink (no earlier version) keeps nothing.
      await putEntities([stroke("n", 1)]);
      expect(await db.revisions.where("parentId").equals("s1").filter((r) => r.entityId === "n").count()).toBe(0);
      await pruneRevisions(T0 + LOCAL_RETENTION + 10 * 60 * 60_000);
      expect(await db.revisions.count()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("writing on what a line opened", () => {
  it("is shown and restored, though the line is closed now", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // After every stamp the tests above made: stamps only go up.
      const at = T0 + 10 * 24 * 60 * 60_000;
      vi.setSystemTime(at);
      const page = pages(LESSON), on = foldRowId("s1", page.keys[0]);
      await putEntities([
        newEntity("section", "nb", "", { order: 0, blocks: [], template: "plain", createdAt: 0 }, "s1"), stroke("a", 100),
        { ...stroke("on", 100), parentId: on }, { ...stroke("other", 100), parentId: foldRowId("s1-2", page.keys[0]) },
      ]);
      vi.setSystemTime(at + 60_000);
      await setDeleted(["on"], true);
      const h = await listSectionHistory("nb", "s1", noRoom), closed = new PageOpening(page.closed, page.sheet, []);
      const items = restorableAt(h, at, closed);
      expect(items.map((i) => [i.id, i.line])).toEqual([["on", closed.titleOf(on)]]);
      expect(items[0].line).toBeTruthy();
      // In the preview it's where the line's contents are, and still kept from their top.
      const then = previewSnapshotAt(h, at, closed).strokes.find((s) => s.id === "on")!;
      expect(then.data.pts[1]).toBeCloseTo(closed.showing([on]).place(on, 10)!, 1);
      expect(items[0].version.data).toMatchObject({ pts: stroke("on", 100).data.pts });
      expect(previewSnapshotAt(h, at).strokes.map((s) => s.id)).toEqual(["a"]);
      await restoreVersions([items[0].version]);
      expect(await db.entities.get("on")).toMatchObject({ deleted: 0, parentId: on });
      expect(closed.nextToOpen(on)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
