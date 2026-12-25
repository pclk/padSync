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

async function loadPictures(url: string, signal?: AbortSignal) {
  const res = await fetch(url, { signal }).catch(e => {
    if (signal?.aborted) throw e;
    throw new PictureTransferError("Couldn't reach padSync to load this page's pictures.");
  });
  if (!res.ok) {
    const message = `Couldn't load this page's pictures (HTTP ${res.status}).`;
    if (res.status === 408 || res.status === 429 || res.status >= 500) throw new PictureTransferError(message);
    throw new Error(message);
  }
  return await res.json().catch(e => {
    if (signal?.aborted) throw e;
    throw new PictureTransferError("The download of this page's pictures was interrupted.");
  }) as { pictures: Record<string, { mime: string; data: string }> };
}

/** The page with every picture in it; an error if any of them can't be had, never a page missing some. */
export async function withPictures(jobId: string, html: string, signal?: AbortSignal): Promise<string> {
  const ids = idsIn(html);
  if (!ids.length) return html;
  const have = new Map(ids.flatMap((id) => (kept.has(id) ? [[id, kept.get(id)!] as const] : [])));
  let missing = ids.filter((id) => !have.has(id));
  while (missing.length) {
    const { pictures } = await loadPictures(`/api/jobs/${encodeURIComponent(jobId)}/pictures?ids=${missing.slice(0, MAX_IDS).join(",")}`, signal);
    // One answer holds as many as fit; the rest are asked for again.
    for (const [id, p] of Object.entries(pictures)) {
      const url = `data:${p.mime};base64,${p.data}`;
      have.set(id, url);
      keep(id, url);
    }
    const left = missing.filter((id) => !have.has(id));
    if (left.length === missing.length) throw new Error("This page's pictures are no longer on the server. Render the week again.");
    missing = left;
  }
  return html.replace(REF, (_, id: string) => `src="${have.get(id)}"`);
}

/** For tests. */
export function forgetPictures() {
  kept.clear();
  keptChars = 0;
}
