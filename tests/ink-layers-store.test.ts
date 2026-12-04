// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { addLayer, DEFAULT_LAYER, deleteLayer, getLayerView, normalizeView, notebookLayers, setLayerView, shownStrokes } from "@/lib/layers";
import { createNotebook, newEntity, putEntities } from "@/lib/store";
import type { NotebookData, StrokeData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Handwriting layers (FT-037) in the store: layers are part of the notebook (synced), the view is
// this device's (db.meta) and survives reopening, changing it writes no ink, deleting a layer erases
// only its ink (recoverably), and exports show what this device shows.

const ink = (id: string, notebookId: string, layerId?: string) =>
  newEntity<"stroke", StrokeData>("stroke", notebookId, "sec", { tool: "pen", color: "#000", size: 3, t0: 0, input: "pen", device: "d", pts: [0, 0, 0.5, 1, 0, 0, 10, 10, 0.5, 1, 0, 8], ...(layerId ? { layerId } : {}) }, id);

beforeEach(async () => {
  await db.entities.clear();
  await db.meta.clear();
});

describe("layers in the store", () => {
  it("adds attempts and corrections to the notebook, named in order", async () => {
    const nb = await createNotebook("Exam");
    const a2 = await addLayer(nb, "attempt");
    const c1 = await addLayer(nb, "correction");
    const a3 = await addLayer(nb, "attempt");
    const layers = notebookLayers((await db.entities.get(nb))!.data as NotebookData);
    expect(layers.map((l) => l.name)).toEqual(["Attempt 1", "Attempt 2", "Corrections", "Attempt 3"]);
    expect(layers.map((l) => l.id)).toEqual([DEFAULT_LAYER, a2.id, c1.id, a3.id]);
    // The notebook row was rewritten: it syncs like any edit.
    expect((await db.entities.get(nb))!.dirty).toBe(1);
  });

  it("keeps this device's view across reopening, and changing it writes no ink", async () => {
    const nb = await createNotebook("Exam");
    const a2 = await addLayer(nb, "attempt");
    await putEntities([ink("one", nb), ink("two", nb, a2.id)]);
    const before = await db.entities.where("[notebookId+kind]").equals([nb, "stroke"]).toArray();
    const view = { activeLayerId: a2.id, hiddenLayerIds: [DEFAULT_LAYER], overlayLayerIds: [], overlayOpacity: 0.3 };
    await setLayerView(nb, view);
    await setLayerView(nb, { ...view, hiddenLayerIds: [], overlayLayerIds: [DEFAULT_LAYER] });
    expect(await db.entities.where("[notebookId+kind]").equals([nb, "stroke"]).toArray()).toEqual(before);
    // "Reopen": read back from storage.
    db.close();
    await db.open();
    const layers = notebookLayers((await db.entities.get(nb))!.data as NotebookData);
    expect(normalizeView(await getLayerView(nb), layers)).toEqual({ ...view, hiddenLayerIds: [], overlayLayerIds: [DEFAULT_LAYER] });
  });

  it("deleting a layer erases only its ink, and never the first layer", async () => {
    const nb = await createNotebook("Exam");
    const a2 = await addLayer(nb, "attempt");
    await putEntities([ink("one", nb), ink("two", nb, a2.id), ink("three", nb, a2.id)]);
    expect(await deleteLayer(nb, a2.id)).toBe(2);
    const rows = await db.entities.where("[notebookId+kind]").equals([nb, "stroke"]).toArray();
    expect(rows.map((r) => [r.id, r.deleted]).sort()).toEqual([["one", 0], ["three", 1], ["two", 1]]);
    expect(notebookLayers((await db.entities.get(nb))!.data as NotebookData).map((l) => l.id)).toEqual([DEFAULT_LAYER]);
    expect(await deleteLayer(nb, DEFAULT_LAYER)).toBe(0);
    expect((await db.entities.get("one"))!.deleted).toBe(0);
  });

  it("exports what this device shows: hidden layers out, compared ones faint", async () => {
    const nb = await createNotebook("Exam");
    const a2 = await addLayer(nb, "attempt");
    const c1 = await addLayer(nb, "correction");
    await putEntities([ink("one", nb), ink("two", nb, a2.id), ink("fix", nb, c1.id)]);
    const sec = { id: "sec", notebookId: nb };
    // Default view: everything shown as written.
    let shown = await shownStrokes(sec);
    expect(shown.solid.map((s) => s.id).sort()).toEqual(["fix", "one", "two"]);
    await setLayerView(nb, { activeLayerId: a2.id, hiddenLayerIds: [DEFAULT_LAYER], overlayLayerIds: [c1.id], overlayOpacity: 0.25 });
    shown = await shownStrokes(sec);
    expect(shown.solid.map((s) => s.id)).toEqual(["two"]);
    expect(shown.faint.map((s) => s.id)).toEqual(["fix"]);
    expect(shown.opacity).toBe(0.25);
  });

  it("a notebook without layers exports all its ink", async () => {
    const nb = await createNotebook("Plain");
    await putEntities([ink("one", nb), ink("two", nb)]);
    const shown = await shownStrokes({ id: "sec", notebookId: nb });
    expect(shown.solid).toHaveLength(2);
    expect(shown.faint).toEqual([]);
  });
});
