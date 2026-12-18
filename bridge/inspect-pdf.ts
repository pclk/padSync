import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { needsPageImage } from "./math-pages.ts";
import { pageNumbers } from "./page-ranges.ts";
import { cleanText, extractPages, readJson, runExtract, sha256, writeJson, type Extracted } from "./pipeline.ts";

export function inspectText(text: Extracted, range: string | null) {
  const selected = range ? pageNumbers(range, text.pages.length) : null;
  const scans = new Set(text.ocr);
  const hash = createHash("sha256");
  const maths: number[] = [];
  let score = -1,
    sample = 0,
    sparse = 0,
    broken = 0,
    ocr = 0,
    chars = 0;
  for (const [i, raw] of text.pages.entries()) {
    const n = i + 1;
    if (selected && !selected.has(n)) continue;
    const page = cleanText(raw).trim();
    const damaged = /[\ufffd\ue000-\uf8ff]|\(cid:\d+\)/i.test(page);
    if (needsPageImage(page)) maths.push(n);
    if (page.length < 30) sparse++;
    if (damaged) broken++;
    if (scans.has(n)) ocr++;
    chars += page.length;
    hash.update(page.replace(/\s+/g, ""));
    const risk = Number(damaged) * 6 + Number(scans.has(n)) * 3 + Number(page.length < 30) * 2 + 1 / (page.length + 1);
    if (risk > score) {
      sample = n;
      score = risk;
    }
  }
  if (!sample) throw new Error("This PDF has no pages.");
  return {
    total: text.pages.length,
    count: selected?.size ?? text.pages.length,
    maths,
    ocr,
    sparse,
    broken,
    sample,
    chars,
    textHash: chars > 200 ? hash.digest("hex") : undefined,
  };
}

export async function inspectPdf(
  file: string,
  work: string,
  fp: string,
  range: string | null,
  uv = "uv",
  signal?: AbortSignal,
) {
  if (!/^[a-f0-9]{64}$/.test(fp) || (await sha256(file)) !== fp) throw new Error("The file changed. Scan the folder again.");
  const key = join(work, "text", fp + ".json");
  const cached = await readJson<Extracted>(key);
  const text = cached ?? (await extractPages(file, uv, signal));
  signal?.throwIfAborted();
  if (!cached) {
    if ((await sha256(file)) !== fp) throw new Error("This PDF changed during inspection. Scan again.");
    await writeJson(key, text);
  }
  const { maths, ...info } = inspectText(text, range);
  let hits = 0;
  for (const n of maths) {
    signal?.throwIfAborted();
    const saved = await readJson<string | { disputed?: boolean }>(join(work, "transcriptions", fp, n + ".json"));
    if (
      typeof saved === "string" ||
      (saved?.disputed &&
        (await stat(join(work, "figures", fp.slice(0, 16) + "-m" + n + ".jpg")).then(
          (f) => f.size > 0,
          () => false,
        )))
    )
      hits++;
  }
  const preview = JSON.parse(await runExtract(["inspect", file, String(info.sample)], uv, signal)) as {
    image: string;
    soft: boolean;
  };
  return {
    ...info,
    ...preview,
    excerpt: cleanText(text.pages[info.sample - 1]).slice(0, 420),
    hits,
    fresh: maths.length - hits,
  };
}
