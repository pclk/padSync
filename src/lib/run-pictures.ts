// The pictures of a course run's pages. The bridge sends them apart from the page, which names each
// by its content (bridge/pictures.ts); they go back in before the page is shown or saved, so a
// notebook holds everything on it and never fetches a picture from anywhere.

const REF = /src="#picture-([0-9a-f]{32})"/g;
/** Pictures kept for the next look at the same run: the preview, then the page it becomes. */
const MAX_KEPT_CHARS = 60_000_000;
/** What one request may ask for (worker/src/api/jobs.ts). */
const MAX_IDS = 100;
/** A picture's room while it loads: `#picture-…` itself would load this page as an image. */
const BLANK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const kept = new Map<string, string>();
let keptChars = 0;

function keep(id: string, url: string) {
  if (kept.has(id)) return;
  kept.set(id, url);
  keptChars += url.length;
  while (keptChars > MAX_KEPT_CHARS && kept.size > 1) {
    const [oldest, was] = kept.entries().next().value!;
    kept.delete(oldest);
    keptChars -= was.length;
  }
}

const idsIn = (html: string) => [...new Set([...html.matchAll(REF)].map((m) => m[1]))];

/** Whether a page still names pictures that aren't in it. */
export const hasRunPictures = (html: string) => html.includes('src="#picture-');

/** The page to show before its pictures are here, or when they can't be had. */
export const withoutPictures = (html: string) => html.replace(REF, `src="${BLANK}"`);

/** A temporary transfer failure. The completed run can still be reviewed
 * once the connection recovers. Missing or expired pictures are separate. */
export class PictureTransferError extends Error {}

async function loadPictures(jobId: string, ids: string[], signal?: AbortSignal) {
  const url = `/api/jobs/${encodeURIComponent(jobId)}/pictures?ids=${ids.join(",")}`;
  const res = await fetch(url, { signal }).catch(e => {
    if (signal?.aborted) throw e;
    throw new PictureTransferError("Couldn't reach padSync to load this page's pictures.");
  });
  if (!res.ok) {
    const message = `Couldn't load this page's pictures (HTTP ${res.status}).`;
    if (res.status === 408 || res.status === 429 || res.status >= 500) throw new PictureTransferError(message);
    throw new Error(message);
  }
  const { pictures } = await res.json().catch(e => {
    if (signal?.aborted) throw e;
    throw new PictureTransferError("The download of this page's pictures was interrupted.");
  }) as { pictures: Record<string, { mime: string; data: string }> };
  if (!ids.some(id => pictures[id])) throw new Error("This page's pictures are no longer on the server. Render the week again.");
  const loaded = new Map<string, string>();
  for (const [id, p] of Object.entries(pictures)) {
    const url = `data:${p.mime};base64,${p.data}`;
    keep(id, url);
    loaded.set(id, url);
  }
  return loaded;
}

// A preview, another poll and publication can all need the same pictures. Share
// the batch even when the callers ask in a different order. A response may only
// contain some of its ids, so each caller rechecks its own list afterwards.
const pending = new Map<string, ReturnType<typeof loadPictures>>();

async function pictureBatch(jobId: string, missing: string[], signal?: AbortSignal) {
  const ids = missing.slice(0, MAX_IDS);
  // A cancellable browser preview owns its request and must not cancel a save.
  if (signal) return loadPictures(jobId, ids, signal);
  const keys = ids.map(id => jobId + "/" + id);
  for (const key of keys) {
    const batch = pending.get(key);
    if (batch) return batch;
  }
  const batch = loadPictures(jobId, ids);
  for (const key of keys) pending.set(key, batch);
  try {
    return await batch;
  } finally {
    for (const key of keys) pending.delete(key);
  }
}

/** The page with every picture in it; an error if any of them can't be had, never a page missing some. */
export async function withPictures(jobId: string, html: string, signal?: AbortSignal): Promise<string> {
  const ids = idsIn(html);
  if (!ids.length) return html;
  const have = new Map(ids.flatMap((id) => (kept.has(id) ? [[id, kept.get(id)!] as const] : [])));
  let missing = ids.filter((id) => !have.has(id));
  while (missing.length) {
    const pictures = await pictureBatch(jobId, missing, signal);
    // One answer holds as many as fit; the rest are asked for again.
    for (const [id, url] of pictures) have.set(id, url);
    missing = missing.filter((id) => !have.has(id));
  }
  return html.replace(REF, (_, id: string) => `src="${have.get(id)}"`);
}

/** For tests. */
export function forgetPictures() {
  kept.clear();
  keptChars = 0;
}
