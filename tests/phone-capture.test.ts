import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// FT-033: a capture made on the phone lands once, in the section chosen when it was made — though
// the iPad moved to another page and sync sent it more than once.

const encoded = vi.hoisted(() => ({ src: "data:image/jpeg;base64,AAAA", width: 2400, height: 1600 }));
vi.mock("@/lib/page-images", async (orig) => ({ ...(await orig<typeof import("@/lib/page-images")>()), encodeImage: vi.fn(async () => encoded) }));
vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

const { db } = await import("@/lib/db");
const { createNotebook, liveSections, putEntities, setDeleted } = await import("@/lib/store");
const pc = await import("@/lib/phone-capture");
const { MAX_IMAGE_SRC } = await import("@/lib/page-images");

beforeEach(async () => {
  await db.entities.clear();
  encoded.src = "data:image/jpeg;base64,AAAA";
});

async function ipadOn(sectionIndex: number) {
  const nb = (await db.entities.where("kind").equals("notebook").first())?.id ?? (await createNotebook("Lecture 3", [0, 1, 2].map(() => ({ blocks: [], template: "dots" as const, minHeight: 900 }))));
  const sections = await liveSections(nb);
  await putEntities([{ id: "presence-ipad", kind: "presence", notebookId: nb, parentId: "", hlc: "", deleted: 0, dirty: 0,
    data: { device: "the-ipad", deviceKind: "ipad", sectionId: sections[sectionIndex].id, offsetY: 0, at: Date.now() } }]);
  return { nb, sections };
}

describe("phone captures", () => {
  it("suggests the page the iPad is on, with titles", async () => {
    const { nb, sections } = await ipadOn(1);
    expect(await pc.resolveActiveSectionTarget()).toEqual({ notebookId: nb, sectionId: sections[1].id, notebookTitle: "Lecture 3", sectionTitle: "Page 2", from: "ipad" });
  });

  it("lands once in the section chosen at capture time, though the iPad turned the page and sync retried", async () => {
    const { sections } = await ipadOn(0);
    const target = (await pc.resolveActiveSectionTarget())!;
    const id = pc.newCaptureId();
    const photo = await pc.createPhotoCapture(new Blob(["jpeg"]), target, id);
    const voice = await pc.createVoiceCapture(new Blob(["opus"], { type: "audio/webm" }), target, 12_400, id);
    // The iPad moves on before the phone is back online.
    await ipadOn(2);
    // Made again (a retry from the phone's queue) and the rows sync applies as it would from the server, twice.
    await pc.createPhotoCapture(new Blob(["jpeg"]), target, id);
    await pc.createVoiceCapture(new Blob(["opus"], { type: "audio/webm" }), target, 12_400, id);
    await db.entities.bulkPut([{ ...photo, dirty: 0 }, { ...voice, dirty: 0 }]);
    await db.entities.bulkPut([{ ...photo, dirty: 0 }, { ...voice, dirty: 0 }]);
    const images = await db.entities.where("kind").equals("image").toArray();
    const notes = await db.entities.where("kind").equals("textbox").toArray();
    expect(images.map((r) => [r.id, r.parentId])).toEqual([[pc.captureImageId(id), sections[0].id]]);
    expect(notes.map((r) => [r.id, r.parentId])).toEqual([[pc.captureVoiceId(id), sections[0].id]]);
    expect(notes[0].data).toMatchObject({ text: expect.stringMatching(/^Voice note · 0:12 ·/), audio: expect.stringMatching(/^data:audio\/webm/) });
    // Placed below what was there: the voice note under the photo.
    expect((notes[0].data as { y: number }).y).toBeGreaterThan((images[0].data as { y: number; h: number }).y + (images[0].data as { h: number }).h);
  });

  it("refuses a photo that can't be made small enough to sync, and says the target is gone when it is", async () => {
    const { nb, sections } = await ipadOn(1);
    const target = (await pc.describeTarget(nb, sections[1].id))!;
    encoded.src = "x".repeat(MAX_IMAGE_SRC + 1);
    await expect(pc.createPhotoCapture(new Blob(["big"]), target)).rejects.toThrow(/small enough/);
    await setDeleted([sections[1].id], true);
    expect(await pc.describeTarget(nb, sections[1].id)).toBeNull();
  });

  it("lists captures still waiting to send", async () => {
    await ipadOn(0);
    const t = (await pc.resolveActiveSectionTarget())!;
    await pc.createPhotoCapture(new Blob(["a"]), t, "cap1");
    expect((await pc.pendingCaptures()).map((p) => [p.id, p.kind])).toEqual([["capture-img-cap1", "photo"]]);
  });
});
