import { nanoid } from "nanoid";
import { db, deviceId } from "./db";
import { encodeImage, MAX_IMAGE_SRC, placeImage } from "./page-images";
import { putEntities } from "./store";
import { PAGE_WIDTH, type Entity, type ImageData, type ImageEntity, type NotebookEntity, type PresenceData, type SectionEntity, type TextBoxData, type TextBoxEntity } from "./types";

// Phone captures (FT-033): a whiteboard photo or a voice note taken on the phone goes to the
// notebook section the iPad or Mac is on — or one picked on the phone — chosen when the capture is
// made, not when the phone gets a connection. It is written to this device's store at once under an
// id made from the capture's own id, so however often sync retries it, it lands once, in that
// section, even if the iPad has moved on to another page meanwhile.

export interface CaptureTarget {
  notebookId: string;
  sectionId: string;
  notebookTitle: string;
  sectionTitle: string;
  /** Where the suggestion came from: the iPad's or Mac's page, or picked here. */
  from: "ipad" | "desktop" | "picked";
}

/** The page another signed-in device is on now (its presence), to send a capture to. */
export async function resolveActiveSectionTarget(): Promise<CaptureTarget | null> {
  const me = deviceId();
  const rows = ((await db.entities.where("kind").equals("presence").toArray()) as Entity<"presence", Partial<PresenceData>>[])
    .filter((r) => !r.deleted && r.data.device !== me && (r.data.deviceKind === "ipad" || r.data.deviceKind === "desktop") && r.data.sectionId && r.notebookId)
    .sort((a, b) => (b.data.at ?? 0) - (a.data.at ?? 0));
  for (const r of rows) {
    const t = await describeTarget(r.notebookId, r.data.sectionId!, r.data.deviceKind as "ipad" | "desktop");
    if (t) return t;
  }
  return null;
}

/** A target from a notebook and section, with their titles; null when either is gone. */
export async function describeTarget(notebookId: string, sectionId: string, from: CaptureTarget["from"] = "picked"): Promise<CaptureTarget | null> {
  const [nb, s] = (await db.entities.bulkGet([notebookId, sectionId])) as [NotebookEntity | undefined, SectionEntity | undefined];
  if (!nb || nb.deleted || !s || s.deleted || s.kind !== "section") return null;
  const n = ((await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).toArray()) as SectionEntity[])
    .filter((x) => !x.deleted).sort((a, b) => a.data.order - b.data.order).findIndex((x) => x.id === sectionId);
  return { notebookId, sectionId, notebookTitle: nb.data.title, sectionTitle: s.data.title ?? `Page ${n + 1}`, from };
}

export const captureImageId = (captureId: string) => `capture-img-${captureId}`;
export const captureVoiceId = (captureId: string) => `capture-voice-${captureId}`;
export const newCaptureId = () => nanoid(16);

/** Below what's on the section already (pictures and notes), so a capture doesn't cover them. */
async function freeY(sectionId: string) {
  const kids = await db.entities.where("[parentId+kind+deleted]").anyOf([[sectionId, "image", 0], [sectionId, "textbox", 0]]).toArray();
  return kids.reduce((m, k) => {
    const d = k.data as Partial<ImageData & TextBoxData>;
    return Math.max(m, (d.y ?? 0) + (d.h ?? 120));
  }, 40) + 40;
}

/**
 * A whiteboard photo as a picture on the target section: downscaled on the phone to fit sync
 * (MAX_IMAGE_SRC), placed below what's there, under the capture's own id. Writing it twice
 * writes the same row.
 */
export async function createPhotoCapture(blob: Blob, target: CaptureTarget, captureId = newCaptureId()): Promise<ImageEntity> {
  const pic = await encodeImage(blob);
  if (!pic || pic.src.length > MAX_IMAGE_SRC) throw new Error("That photo couldn't be made small enough to send. Try again closer up.");
  const existing = (await db.entities.get(captureImageId(captureId))) as ImageEntity | undefined;
  if (existing) return existing;
  const top = await freeY(target.sectionId);
  const placed = placeImage(pic.width, pic.height, PAGE_WIDTH * 0.66, top);
  const row: ImageEntity = {
    id: captureImageId(captureId), kind: "image", notebookId: target.notebookId, parentId: target.sectionId, hlc: "", deleted: 0, dirty: 1,
    data: { src: pic.src, ...placed, y: top } as ImageData,
  };
  const [saved] = await putEntities([row]);
  return saved as ImageEntity;
}

/** A voice note small enough to ride in its note (32 kbps: about four minutes). */
export const MAX_VOICE_SRC = 1_100_000;

/** A voice note as a note on the target section, its recording playable in it, under the capture's id. */
export async function createVoiceCapture(audio: Blob, target: CaptureTarget, durationMs: number, captureId = newCaptureId(), now = Date.now()): Promise<TextBoxEntity> {
  const existing = (await db.entities.get(captureVoiceId(captureId))) as TextBoxEntity | undefined;
  if (existing) return existing;
  const bytes = new Uint8Array(await audio.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const src = `data:${audio.type || "audio/webm"};base64,${btoa(bin)}`;
  if (src.length > MAX_VOICE_SRC) throw new Error("That voice note is too long to send. Keep it under about four minutes.");
  const secs = Math.round(durationMs / 1000);
  const when = new Date(now).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const row: TextBoxEntity = {
    id: captureVoiceId(captureId), kind: "textbox", notebookId: target.notebookId, parentId: target.sectionId, hlc: "", deleted: 0, dirty: 1,
    data: { x: Math.round(PAGE_WIDTH * 0.55), y: await freeY(target.sectionId), w: 360, text: `Voice note · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")} · ${when}`, fontSize: 16, color: "#334155", audio: src },
  };
  const [saved] = await putEntities([row]);
  return saved as TextBoxEntity;
}

/** Captures this phone has made that sync hasn't sent yet (dirty), with where they're going. */
export async function pendingCaptures(): Promise<{ id: string; kind: "photo" | "voice"; sectionId: string; notebookId: string }[]> {
  const rows = await db.entities.where("dirty").equals(1).toArray();
  return rows.filter((r) => r.id.startsWith("capture-")).map((r) => ({ id: r.id, kind: r.id.startsWith("capture-img-") ? "photo" : "voice", sectionId: r.parentId, notebookId: r.notebookId }));
}
