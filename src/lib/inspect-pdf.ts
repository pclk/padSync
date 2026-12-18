import { lecternFetch } from "./lectern";
export type PdfInspection = Awaited<ReturnType<typeof import("../../bridge/inspect-pdf").inspectPdf>>;

export async function checkPdf(
  code: string,
  path: string,
  fingerprint: string,
  pages?: string,
  admin = false,
  signal?: AbortSignal,
) {
  const address = [code, ...path.split("/")].map(encodeURIComponent).join("/");
  const query = new URLSearchParams({ fp: fingerprint });
  if (pages && pages !== "all") query.set("pages", pages);
  const info = await lecternFetch<PdfInspection>("/inspect/" + address + "?" + query, { signal });
  if (admin) {
    info.fresh = 0;
    info.hits = 0;
  }
  const warnings = [
    info.soft && "Possibly blurry sample",
    info.broken && info.broken + " pages with broken symbols. Check equations.",
    info.sparse && info.sparse + " pages with little text",
    info.ocr && info.ocr + " pages needed OCR",
  ].filter(Boolean);
  const summary = [
    info.count + " of " + info.total + " pages",
    info.fresh + " possible new maths pages",
    info.hits + " cached",
    ...warnings,
  ].join(" · ");
  return { ...info, summary };
}
