// What a job's files may be (src/lib/context.ts builds them; the Worker checks them).
// No DOM types here: the Worker (worker/src/api/jobs.ts) imports this too.

/** Total payload bytes (fileBytes). Keeps a job request under 4.5 MB, and a job's row in the room
 * under SQLite's 8 MB (worker/src/api/jobs.ts ROW_BYTES). */
export const MAX_BUNDLE_BYTES = 3_200_000;
export const MAX_BUNDLE_FILES = 64;
/** One optional folder, then a name; no leading dot, so no `..` and no hidden files. */
export const BUNDLE_PATH_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const AUDIO_MIMES = ["audio/mp4", "audio/webm", "audio/ogg", "audio/wav", "audio/mpeg"] as const;
export const BUNDLE_MIMES = ["text/markdown", "text/plain", "application/json", "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", PPTX_MIME, DOCX_MIME, ...AUDIO_MIMES] as const;
/** A recorded voice message on a chat turn: the Mac transcribes it into the question (bridge/lib.ts). */
export const VOICE_PATH_RE = /^voice-message\.(?:m4a|webm|ogg|wav|mp3)$/;
export type BundleMime = (typeof BUNDLE_MIMES)[number];
/** Binary files travel as base64, the rest as text. */
const utf8 = new TextEncoder();
/** What a file costs where it is sent and stored: base64 length, or the UTF-8 length of its text as JSON. */
export function fileBytes(f: { text?: string; base64?: string }) {
  return f.base64 != null ? f.base64.length : utf8.encode(JSON.stringify(f.text ?? "")).length;
}
export const isBinaryMime = (m: string) => m.startsWith("image/") || m.startsWith("audio/") || m === "application/pdf" || m === PPTX_MIME || m === DOCX_MIME;
