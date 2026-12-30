// Puts the course's textbooks on a week's pages (docs/developer/10-courses-and-pipeline.md, "The textbook"): which
// of the course's files are books, which of their sections the week is about, and pictures of the
// parts the model picked (bridge/textbook.ts) and their full pages, each under the
// concept it teaches. Nobody files a book under a week or types a page range.
// Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { keptWriting, type KeptWriting } from "./kept.ts";
import { protectedSource } from "./source-library.ts";
import { pairKey } from "./pairs.ts";
import { checkCuttings, cuttingsKey, type Checked, type Picked } from "./book-check.ts";
import { covered } from "./practice-answers.ts";
import { clipPages, partSheets, ruledPages, FOLDED_PICTURE, MIME, type PictureKind, type SentPicture } from "./pictures.ts";
import type { BookPages, BookPart } from "./pages.ts";
import { cleanText, runExtract, type AgentTask, type PipelineSource, type StepOutcome, type WeekWork } from "./pipeline.ts";
import {
  BOOK_FOLDER, bookName, bookSections, partBoxes, isBook, matchSections, maybeBook, pickFromBook, printedNumbers, titleMatch,
  type Book, type BookConcept, type BookSection, type BookPick, type Box, type Line, type Outline, type PageLayout, type Rect, type SectionMatch, type Span,
} from "./textbook.ts";

/** Reading a book's file (bridge/extract.py outline, booktext, lines, clips). */
export interface BookTools {
  outline: (file: string) => Promise<Outline>;
  text: (file: string) => Promise<string[]>;
  lines: (file: string, pages: number[]) => Promise<Record<string, PageLayout>>;
  clips: (file: string, specs: string[], o: { kind: PictureKind; width: number; quality: number }) => Promise<Uint8Array[]>;
  /** What a model sees to look over the cuttings (bridge/book-check.ts); absent: they are shown as code cut them. */
  sheets?: ReturnType<typeof partSheets>;
  ruled?: ReturnType<typeof ruledPages>;
}

/** A long scan without a text layer is read by OCR once, about half a second a page. */
const BOOK_TEXT_MS = 30 * 60_000;

export function bookTools(uvBin = "uv", signal?: AbortSignal): BookTools {
  const run = async <T>(args: string[], timeoutMs?: number) => JSON.parse(await runExtract(args, uvBin, signal, timeoutMs)) as T;
  return {
    outline: (file) => run<Outline>(["outline", file]),
    text: async (file) => (await run<{ pages: string[] }>(["booktext", file], BOOK_TEXT_MS)).pages.map(cleanText),
    lines: (file, pages) => run<Record<string, PageLayout>>(["lines", file, ...pages.map(String)]),
    clips: clipPages(uvBin, signal),
    sheets: partSheets(uvBin, signal),
    ruled: ruledPages(uvBin, signal),
  };
}

/** The book's part of a week's pages, and what the Lesson says of where it came from. */
export interface WeekBook {
  parts: Map<string, BookPart[]>;
  pages: Map<string, BookPages[]>;
  rest: BookPages[];
  used: { id: string; name: string; sections: string[]; pages: number; parts: number }[];
  /** Past the run's writing time with parts still to pick. */
  waiting: boolean;
}

/** Books a week draws on, and pages of them it can hold: at about 80 KB each, far below the 50 MB you allowed. */
const MOST_BOOKS = 2;
const MOST_PAGES = 120;
/** Pages behind one drop-down: more would be too big for one section to sync (src/lib/html-page.ts). */
const FOLD_PAGES = 12;

/** Keep short readings intact. On long readings retain every page used by
 * a selection (including a failed crop) and the beginning of each section.
 * An unmatched chapter or a failed picker still needs its full-page fallback. */
export function readingPages(pages: number[], sections: BookSection[], picks: BookPick[], fullBooks?: boolean) {
  if (fullBooks || pages.length <= FOLD_PAGES || !picks.length) return pages;
  const keep = new Set(picks.flatMap(p => p.from.map(line => line.page)));
  // Two sections can start and end on the same page. A selection in the
  // first one does not supply any reading for the second.
  const selected = new Set(picks.map(p => p.section));
  for (const {id, from, to} of sections) {
    if (!selected.has(id)) {
      for (const p of range(from, to)) keep.add(p);
    }
    keep.add(from);
  }
  return pages.filter(p => keep.has(p));
}
/** Lines of the book in sight are a JPEG, for the iPad's PDF of the page (bridge/pictures.ts). */
const LINES_OPEN = { kind: "jpg", width: 1100, quality: 62 } as const;
const PAGE_FOLDED = { ...FOLDED_PICTURE, quality: 45 } as const;
/** A book is rarely this small, and opening every handout to ask would take a while. */
const SMALL_FILE = 400_000;

interface Found { source: PipelineSource; file: string; outline: Outline; book?: Promise<Book | undefined> }

const readJson = async <T>(file: string) => {
  try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return undefined; }
};

export class CourseBooks {
  #found = new Map<string, Found>();
  #tools: BookTools;
  #work: string;
  #warn: (s: string) => void;
  constructor(tools: BookTools, work: string, warn: (s: string) => void) {
    this.#tools = tools;
    this.#work = work;
    this.#warn = warn;
  }

  get size() { return this.#found.size; }
  has(id: string) { return this.#found.has(id); }
  ids() { return [...this.#found.keys()]; }

  #folder(s: PipelineSource) { return join(this.#work, "books", s.fingerprint); }

  async #keep<T>(s: PipelineSource, name: string, make: () => Promise<T>): Promise<T> {
    const file = join(this.#folder(s), `${name}.json`);
    const have = await readJson<T>(file);
    if (have !== undefined) return have;
    const made = await make();
    await mkdir(this.#folder(s), { recursive: true });
    await writeFile(file, JSON.stringify(made));
    return made;
  }

  /**
   * Which of the course's files are its books: long PDFs with sections, in a Textbooks folder or not,
   * that aren't slides, answers or one week's file. A course with nothing but books has no weekly
   * files to match them to, so there they are read like any other file.
   */
  async find(sources: PipelineSource[], o: { fileOf: (s: PipelineSource) => Promise<string>; pageCount: (s: PipelineSource) => Promise<number | undefined>; skip?: string[] }) {
    const live = sources.filter((s) => s.state !== "deleted" && s.class !== "admin");
    const maybe = live.filter((s) => s.book === undefined ? s.class === "readable" && maybeBook(s.path) && !protectedSource(s.path) && (BOOK_FOLDER.test(s.path) || !pairKey(s.path)) : s.book && /\.pdf$/i.test(s.path));
    for (const s of maybe) {
      const known = s.book ? undefined : await o.pageCount(s);
      if (known !== undefined && !isBook(s.path, known)) continue;
      try {
        const file = await o.fileOf(s);
        if (!s.book && !BOOK_FOLDER.test(s.path) && known === undefined && (await stat(file)).size < SMALL_FILE) continue;
        const outline = await this.#keep(s, "outline", () => this.#tools.outline(file));
        if (!s.book && (!isBook(s.path, outline.pages) || (outline.wide && !BOOK_FOLDER.test(s.path)))) continue;
        // Its bookmarks say where its sections are; a book without any is read for its running heads.
        if (outline.toc.length < 3 && !(await this.#open({ source: s, file, outline }))) continue;
        this.#found.set(s.id, { source: s, file, outline });
      } catch (e) {
        if ((e as Error).message === "cancelled") throw e;
        // Not there or not readable: an ordinary reading of it says so.
      }
    }
    if (!live.some((s) => !this.#found.has(s.id))) this.#found.clear();
    // Books you set aside are still books (never read as a week's file), just not shown.
    for (const id of o.skip ?? []) { const f = this.#found.get(id); if (f) f.book = Promise.resolve(undefined); }
  }

  #open(f: Found): Promise<Book | undefined> {
    return (f.book ??= (async () => {
      try {
        const pages = await this.#keep(f.source, "text", () => this.#tools.text(f.file));
        let sections = bookSections(f.outline, pages);
        // One you called a textbook is matched a few pages at a time when it has no sections of its own.
        if (sections.length < 3 && f.source.book) sections = pageRuns(f.outline.pages);
        if (sections.length < 3 && !f.source.book) return undefined;
        return { id: f.source.id, name: f.source.name, pages, sections, printed: printedNumbers(pages) };
      } catch (e) {
        if ((e as Error).message === "cancelled") throw e;
        this.#warn(`${f.source.name}: the textbook couldn't be read (${(e as Error).message})`);
        return undefined;
      }
    })());
  }

  /** The sections of the course's books a week is about, best books first. */
  async match(texts: string[], topics: string[]): Promise<{ found: Found; book: Book; matches: SectionMatch[] }[]> {
    if (!texts.some((t) => t.trim())) return [];
    let candidates = [...this.#found.values()];
    // A shelf of books: their section titles say which are about this week, without reading them all.
    if (candidates.length > MOST_BOOKS) {
      candidates = candidates.map((f) => ({ f, score: titleMatch(f.outline, topics) || (f.source.book ? 0.001 : 0) })).filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score).slice(0, MOST_BOOKS + 1).map((x) => x.f);
    }
    const out: { found: Found; book: Book; matches: SectionMatch[]; shared: number; score: number }[] = [];
    for (const found of candidates) {
      const book = await this.#open(found);
      if (!book) continue;
      const matches = matchSections(book, texts, topics);
      if (matches.length) out.push({ found, book, matches, shared: matches.reduce((n, m) => n + m.shared.length, 0), score: Math.max(...matches.map((m) => m.score)) });
    }
    const best = out.sort((a, b) => b.shared - a.shared || b.score - a.score);
    // A book the lecturer clearly teaches from doesn't need a second opinion from a loose match.
    return best.filter((x, i) => i < MOST_BOOKS && (i === 0 || x.shared > 0 || (best[0].shared < 2 && x.score >= best[0].score * 0.7)));
  }

  async week(o: {
    week: number;
    label: string;
    concepts: BookConcept[];
    texts: string[];
    agent: AgentTask;
    /** Only what an earlier run picked. */
    cacheOnly?: boolean;
    fullBooks?: boolean;
    /** Study modes may supply independently checked answers, separate from printed keys. */
    derive?: boolean;
    reviewer?: string;
    /** A revised or rewritten lesson keeps the parts chosen for it before ("keep") or gets them chosen afresh ("again"). */
    parts?: "keep" | "again";
    kept?: KeptWriting;
    estimate?: WeekWork;
    /** Model calls at a time for one book. */
    writers?: number;
    /** The src that stands for a picture on the page (RunPictures.add). */
    add: (data: Uint8Array, mime: SentPicture["mime"]) => string;
    progress?: (s: string) => void;
    outcome?: StepOutcome;
  }): Promise<WeekBook | undefined> {
    const chosen = await this.match(o.texts, o.concepts.map((c) => c.label));
    if (!chosen.length) return undefined;
    const saved = o.kept ?? keptWriting();
    const folder = join(this.#work, "books", "picks");
    const out: WeekBook = { parts: new Map(), pages: new Map(), rest: [], used: [], waiting: false };
    let room = MOST_PAGES;
    for (const { found, book, matches: all } of chosen) {
      // The surest sections first, when the week matches more than it can hold.
      const fits = new Set<SectionMatch>();
      for (const m of [...all].sort((a, b) => b.shared.length - a.shared.length || b.score - a.score)) {
        const n = m.section.to - m.section.from + 1;
        if (n > room) { this.#warn(`${o.label}: ${bookName(book.name)} ${sectionLabel(m.section)} is ${n} pages, too many to put on the page`); continue; }
        room -= n;
        fits.add(m);
      }
      const matches = all.filter((m) => fits.has(m));
      if (!matches.length) continue;
      const s = found.source;
      const pageNumbers = [...new Set(matches.flatMap(({ section: x }) => range(x.from, x.to)))].sort((a, b) => a - b);
      const layouts = await this.#layouts(found, [...new Set([...pageNumbers, ...matches.flatMap((m) => m.section.answers ?? [])])]);
      const lines = new Map([...layouts].map(([p, l]) => [p, l.lines]));
      const drawings = new Map([...layouts].map(([p, l]) => [p, l.drawings]));
      let picks: BookPick[] = [];
      const filed = new Map<number, string>();
      try {
        const got = await pickFromBook({
          book, matches, concepts: o.concepts, lines, agent: o.agent, label: o.label, progress: o.progress, outcome: o.outcome, cacheOnly: o.cacheOnly,
          load: (key) => saved.read(join(folder, `${key}.json`)),
          save: (key, value) => saved.write(join(folder, `${key}.json`), value as object),
          again: o.parts === "again", previous: out.parts, writers: o.writers,
          ...(o.parts ? { earlier: () => newest(folder, saved) } : {}),
        });
        picks = got.picks;
        for (const p of got.pages) filed.set(p.page, p.concept);
        out.waiting ||= got.waiting;
        if (o.estimate && got.waiting) o.estimate.pick = true;
      } catch (e) {
        if ((e as Error).message === "cancelled") throw e;
        this.#warn(`${o.label}: showing the textbook's pages without choosing from them (${(e as Error).message})`);
      }
      // Every picture in one go: opening a 280 MB scan is most of the time a clip takes.
      const open: string[] = [];
      const folded = readingPages(pageNumbers, matches.map(m => m.section), picks, o.fullBooks).map(String);
      const specs = (boxes: Box[], hidden: boolean) => boxes.map((b) => {
        const spec = specOf(b);
        (hidden ? folded : open).push(spec);
        return { spec, hidden };
      });
      const cut = await this.#checked(found, picks.map(pick => ({
        pick, images: partBoxes(pick.from, lines, drawings), answers: partBoxes(pick.answers ?? [], lines, drawings),
        answerPages: pick.kind === "practice" ? matches.find(m => m.section.id === pick.section)?.section.answers : undefined,
      })), lines, saved, o);
      if (o.estimate) continue;
      const planned = picks.flatMap((p, i) => {
        const { images, answers, practice, beyond } = cut[i];
        const left = cut[i].left || (p.kind === "practice" && (!covered(practice) || (!!practice?.supplied.length !== !!answers.length))
          ? "no verified answer set" : "");
        // Its pages are under "Book pages": better there, whole, than here in pieces.
        if (left) { this.#warn(`${o.label} · ${p.concept} · source note · “${p.title}” from the textbook (${printed(book, p.from.map((x) => x.page))}) is only under Book pages: ${left}`); return []; }
        return [{ p, beyond, practice, answerPages:answers.map(a=>a.page), images: specs(images, p.kind === "proof" || p.kind === "extra" || !!beyond), answers: specs(answers, true) }];
      });
      o.progress?.(`${o.label}: textbook pictures`);
      const pictures = new Map([
        ...(await this.#clips(found, open, LINES_OPEN)).map(([k, v]) => [`o${k}`, o.add(v, MIME[LINES_OPEN.kind])] as const),
        ...(await this.#clips(found, folded, PAGE_FOLDED)).map(([k, v]) => [`f${k}`, o.add(v, MIME[PAGE_FOLDED.kind])] as const),
      ]);
      const src = (x: { spec: string; hidden: boolean }) => pictures.get(`${x.hidden ? "f" : "o"}${x.spec}`);
      const shown = (list: { spec: string; hidden: boolean }[]) => list.map(src).filter((v): v is string => !!v);
      let featured = 0;
      for (const { p, beyond, images, answers, practice, answerPages } of planned) {
        const made = shown(images);
        const back = shown(answers);
        if (!made.length || made.length !== images.length || back.length !== answers.length) {
          this.#warn(o.label + " · source note · “" + p.title + "” is only under Book pages because a picture was unavailable.");
          continue;
        }
        featured++;
        const list = out.parts.get(p.concept) ?? [];
        list.push({
          id: `book-${createHash("sha256").update(JSON.stringify([s.id, p.from])).digest("hex").slice(0, 12)}`,
          kind: p.kind, title: p.title, ...(beyond ? { beyond } : {}), ...(p.why ? { why: p.why } : {}), cite: `${bookName(book.name)}${/^\d/.test(p.section) ? `, §${p.section}` : ""}, ${printed(book, p.from.map((x) => x.page))}`,
          where: printed(book, p.from.map((x) => x.page)), page: p.from[0].page, sourceId: s.id, images: made,
          ...(practice ? { practice } : {}),
          ...(back.length ? { answers: { images: back, where: `${bookName(book.name)}, ${printed(book, answerPages)}` } } : {}),
        });
        out.parts.set(p.concept, list);
      }
      // Whole pages, by section and concept, in the order of the book.
      const seen = new Set<number>();
      for (const { section } of matches) {
        const groups = new Map<string, number[]>();
        for (const page of range(section.from, section.to)) {
          if (seen.has(page) || !pictures.has(`f${page}`)) continue;
          seen.add(page);
          const at = filed.get(page) ?? "";
          (groups.get(at) ?? groups.set(at, []).get(at)!).push(page);
        }
        for (const [concept, list] of groups) for (let i = 0; i < list.length; i += FOLD_PAGES) {
          const some = list.slice(i, i + FOLD_PAGES);
          const pages: BookPages = {
            cite: `${bookName(book.name)}, ${sectionLabel(section)}`, where: printed(book, some), sourceId: s.id,
            pages: some.map((page) => ({ page, where: printed(book, [page]), image: pictures.get(`f${page}`)! })),
          };
          if (concept) out.pages.set(concept, [...(out.pages.get(concept) ?? []), pages]);
          else out.rest.push(pages);
        }
      }
      out.used.push({ id: s.id, name: bookName(book.name), sections: matches.map((m) => sectionLabel(m.section)), pages: seen.size, parts: featured });
    }
    return out.used.length ? out : undefined;
  }

  /** The cuttings as a model that looked at them left them; as code cut them, if none could. */
  async #checked(f: Found, parts: Picked[], lines: Map<number, Line[]>, saved: KeptWriting,
    o: { label: string; concepts: BookConcept[]; agent: AgentTask; derive?: boolean; reviewer?: string; estimate?: WeekWork; cacheOnly?: boolean; progress?: (s: string) => void; outcome?: StepOutcome }): Promise<Checked[]> {
    const { sheets, ruled } = this.#tools;
    if (!parts.length || !sheets || !ruled) return parts;
    const file = join(this.#work, "books", "cuttings", `${cuttingsKey(f.source.fingerprint, parts, o.derive, o.reviewer)}.json`);
    const have = await saved.read<{ parts: Checked[] }>(file);
    if (have?.parts.length === parts.length && (o.cacheOnly || !have.parts.some(p => p.retry))) {
      if (o.estimate) o.estimate.checked += parts.length;
      return have.parts;
    }
    if (o.estimate) o.estimate.unchecked += parts.filter(p => p.images.length).length;
    if (o.cacheOnly) return parts;
    try {
      const checked = await checkCuttings({
        parts, derive: o.derive, concepts: o.concepts, lines, agent: o.agent, label: o.label, progress: o.progress, outcome: o.outcome,
        tools: { sheets, ruled: (pages) => ruled(f.file, pages),
          pictures: async (boxes) => { const made = new Map(await this.#clips(f, boxes.map(specOf), LINES_OPEN)); return boxes.map((b) => made.get(specOf(b))!); } },
      });
      await saved.write(file, { parts: checked });
      return checked;
    } catch (e) {
      if ((e as Error).message === "cancelled") throw e;
      this.#warn(`${o.label}: the textbook's cuttings weren't looked over (${(e as Error).message}), so some may be untidy`);
      return parts;
    }
  }

  async #layouts(f: Found, pages: number[]) {
    const out = new Map<number, PageLayout>();
    const file = (p: number) => join(this.#folder(f.source), "layout", `${p}.json`);
    const missing: number[] = [];
    for (const p of pages) {
      const have = await readJson<PageLayout>(file(p));
      if (have) out.set(p, have); else missing.push(p);
    }
    if (missing.length) {
      const got = await this.#tools.lines(f.file, missing);
      await mkdir(join(this.#folder(f.source), "layout"), { recursive: true });
      for (const p of missing) {
        const layout = got[p] ?? { lines: [], drawings: [] };
        out.set(p, layout);
        await writeFile(file(p), JSON.stringify(layout));
      }
    }
    return out;
  }

  /** The asked-for pages and boxes as pictures, made once and kept beside the course's other figures. */
  async #clips(f: Found, wanted: string[], how: { kind: PictureKind; width: number; quality: number }): Promise<[string, Uint8Array][]> {
    const specs = [...new Set(wanted)];
    const folder = join(this.#folder(f.source), "clips");
    const name = (spec: string) => join(folder, `${createHash("sha256").update(spec).digest("hex").slice(0, 16)}-${how.width}-${how.quality}.${how.kind}`);
    const have = new Map<string, Uint8Array>();
    for (const spec of specs) {
      const data = await readFile(name(spec)).catch(() => null);
      if (data?.length) have.set(spec, data);
    }
    const missing = specs.filter((x) => !have.has(x));
    // In page order, so boxes on a page are cut from one drawing of it.
    missing.sort((a, b) => parseInt(a) - parseInt(b));
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < missing.length; i += 40) {
      const some = missing.slice(i, i + 40);
      const made = await this.#tools.clips(f.file, some, how);
      for (const [k, spec] of some.entries()) if (made[k]?.length) {
        have.set(spec, made[k]);
        await writeFile(name(spec), made[k]);
      }
    }
    return specs.flatMap((x) => (have.has(x) ? [[x, have.get(x)!] as [string, Uint8Array]] : []));
  }
}

/** What earlier runs picked, the latest first. */
async function newest(folder: string, saved: KeptWriting) {
  const files = await Promise.all((await readdir(folder).catch(() => [])).filter((f) => f.endsWith(".json"))
    .map(async (f) => ({ file: join(folder, f), at: (await stat(join(folder, f))).mtimeMs })));
  return (await Promise.all(files.sort((a, b) => b.at - a.at).map((f) => saved.read(f.file)))).filter((x) => !!x);
}

const RUN_PAGES = 8;
const pageRuns = (pages: number): BookSection[] => Array.from({ length: Math.ceil(pages / RUN_PAGES) }, (_, i) => {
  const from = i * RUN_PAGES + 1, to = Math.min(pages, from + RUN_PAGES - 1);
  return { id: `s${i + 1}`, title: `PDF ${from === to ? `page ${from}` : `pages ${from}–${to}`}`, from, to };
});

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
const corners = (r: Rect) => [r.x0, r.y0, r.x1, r.y1].map((v) => v.toFixed(4)).join(":");
const specOf = (b: Box) => `${b.page}:${corners(b)}${(b.also ?? []).map((r) => `+${corners(r)}`).join("")}${(b.without ?? []).map((r) => `-${corners(r)}`).join("")}`;
const sectionLabel = (s: { id: string; title: string }) => (/^\d/.test(s.id) ? `§${s.id}` : s.title);

/** "p. 24", "pp. 21–24", "pp. 21, 24" or "p. A11": as printed on the pages, else the PDF's own count. */
function printed(book: Pick<Book, "printed">, pages: number[]) {
  const list = [...new Set(pages)].sort((a, b) => a - b);
  const known = list.every((p) => book.printed[p - 1]);
  const runs: string[][] = [];
  let next = "";
  for (const p of list) {
    const label = known ? book.printed[p - 1]! : String(p);
    if (label === next) runs.at(-1)!.push(label);
    else runs.push([label]);
    next = label.replace(/\d+$/, (n) => String(Number(n) + 1));
  }
  return `${known ? "" : "PDF "}${list.length > 1 ? "pp." : "p."} ${runs.map((r) => (r.length > 1 ? `${r[0]}–${r.at(-1)}` : r[0])).join(", ")}`;
}
