// Pandoc's plain-text blocks, for Markdown course files read as documents (renderMarkdownDocument
// in src/lib/markdown.ts). Course websites saved as Markdown come out of pandoc (or something like
// it) with tables drawn in text, which GitHub Markdown reads as run-together paragraphs:
//
// - grid tables: `+----+----+` borders and `|` sides, cells spanning rows and columns, sometimes
//   with the top or bottom border missing (a table cut out of a page's layout);
// - simple and multiline tables: columns marked by a line of dash groups (`-----  -----`), one
//   line a row, or rows of several lines separated by blank lines;
// - preformatted text (a calendar, a timetable): lines laid out with runs of spaces.
//
// Pure: lines in, structure out. The caller renders the cells' text as Markdown.

/** One cell of a grid table: where it starts (row, column) and how far it spans, and its text. */
export interface GridCell {
  row: number;
  col: number;
  rowspan: number;
  colspan: number;
  text: string;
}

export interface GridTable {
  /** Rows of cells; a spanning cell is in the row it starts in only. */
  rows: GridCell[][];
  /** How many rows (from the top) are the header: those above a `+====+` border. */
  head: number;
}

const BORDER = /^\+(?:[-=:]+\+)+$/;

/** Strips the indentation the lines share. */
export function dedent(lines: string[]): string[] {
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length));
  return Number.isFinite(indent) ? lines.map((l) => l.slice(indent)) : lines;
}

/**
 * A grid table from its lines (each starting with `+` or `|` after the shared indentation), or
 * null when its borders don't make a table. A missing top or bottom border is drawn in from the
 * table's full-width border.
 */
export function parseGridTable(input: string[]): GridTable | null {
  let lines = dedent(input).map((l) => l.trimEnd());
  if (!lines.length) return null;
  const full = lines.find((l) => BORDER.test(l));
  if (!full) return null;
  const plain = full.replace(/[=:]/g, "-");
  if (!lines[0].startsWith("+")) lines = [plain, ...lines];
  if (!lines.at(-1)!.startsWith("+")) lines = [...lines, plain];
  const width = Math.max(...lines.map((l) => l.length));
  const g = lines.map((l) => l.padEnd(width));
  const h = g.length;
  const at = (r: number, c: number) => g[r]?.[c] ?? " ";

  // docutils' grid table scan: from a top-left corner, along the top to a corner whose right side
  // runs down to a corner whose bottom runs back to the left side. A corner the scan can't close
  // from is passed over, which is how a cell spans columns or rows.
  const scanLeft = (top: number, left: number, bottom: number, right: number) => {
    for (let c = right - 1; c > left; c--) if (!"-=:+".includes(at(bottom, c))) return false;
    if (at(bottom, left) !== "+") return false;
    for (let r = bottom - 1; r > top; r--) if (!"|+".includes(at(r, left))) return false;
    return true;
  };
  const scanDown = (top: number, left: number, right: number) => {
    for (let r = top + 1; r < h; r++) {
      const ch = at(r, right);
      if (ch === "+" && scanLeft(top, left, r, right)) return r;
      if (ch !== "+" && ch !== "|") return -1;
    }
    return -1;
  };
  const scanCell = (top: number, left: number) => {
    for (let c = left + 1; c < width; c++) {
      const ch = at(top, c);
      if (ch === "+") {
        const bottom = scanDown(top, left, c);
        if (bottom >= 0) return { bottom, right: c };
      } else if (!"-=:".includes(ch)) return null;
    }
    return null;
  };

  type Box = { top: number; left: number; bottom: number; right: number };
  const boxes: Box[] = [];
  const seen = new Set<string>();
  const corners: [number, number][] = [[0, 0]];
  while (corners.length) {
    corners.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const [top, left] = corners.shift()!;
    const key = `${top},${left}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (top >= h - 1 || at(top, left) !== "+") continue;
    const found = scanCell(top, left);
    if (!found) continue;
    boxes.push({ top, left, ...found });
    if (found.right < width - 1) corners.push([top, found.right]);
    if (found.bottom < h - 1) corners.push([found.bottom, left]);
  }
  if (!boxes.length) return null;

  // Every character inside the table is in exactly one cell, or the borders didn't make a table.
  // The full-width border's last corner: the table's right side.
  const lastCol = plain.length - 1;
  if (Math.max(...boxes.map((b) => b.right)) !== lastCol) return null;
  const area = boxes.reduce((n, b) => n + (b.bottom - b.top) * (b.right - b.left), 0);
  if (area !== (h - 1) * lastCol) return null;

  const ys = [...new Set(boxes.flatMap((b) => [b.top, b.bottom]))].sort((a, b) => a - b);
  const xs = [...new Set(boxes.flatMap((b) => [b.left, b.right]))].sort((a, b) => a - b);
  const rows: GridCell[][] = ys.slice(0, -1).map(() => []);
  for (const b of boxes.sort((p, q) => p.top - q.top || p.left - q.left)) {
    const row = ys.indexOf(b.top);
    const col = xs.indexOf(b.left);
    const text = dedent(g.slice(b.top + 1, b.bottom).map((l) => l.slice(b.left + 1, b.right).trimEnd())).join("\n").trim();
    rows[row].push({ row, col, rowspan: ys.indexOf(b.bottom) - row, colspan: xs.indexOf(b.right) - col, text });
  }
  const headBorder = ys.findIndex((y) => y > 0 && y < h - 1 && g[y].includes("="));
  return { rows, head: headBorder > 0 ? headBorder : 0 };
}

/** A line of two or more dash groups: a simple or multiline table's column marks. */
export const DASH_COLUMNS = /^[ \t]*-{3,}(?:[ \t]+-{3,})+[ \t]*$/;

export interface DashTable {
  head: string[] | null;
  rows: string[][];
}

/** The columns a dash line marks: where each starts (the last runs to the end of the line). */
function columns(dashes: string) {
  return [...dashes.matchAll(/-+/g)].map((m) => m.index!);
}

function cut(line: string, starts: number[]) {
  return starts.map((s, i) => line.slice(s, starts[i + 1] ?? undefined).trim());
}

/**
 * A simple or multiline table at the start of `lines`, and how many lines it takes, or null.
 * - `Head  Head` over a dash line, then a row a line, to a blank line;
 * - a dash line, rows, and a closing dash line: a row a line, or (with blank lines between)
 *   rows of several lines, each cell's lines joined.
 */
export function parseDashTable(lines: string[]): { table: DashTable; used: number } | null {
  if (lines.length >= 3 && lines[0].trim() && !DASH_COLUMNS.test(lines[0]) && DASH_COLUMNS.test(lines[1])) {
    const starts = columns(lines[1]);
    let end = 2;
    while (end < lines.length && lines[end].trim() && !DASH_COLUMNS.test(lines[end])) end++;
    if (end === 2) return null;
    const closed = end < lines.length && DASH_COLUMNS.test(lines[end]);
    return { table: { head: cut(lines[0], starts), rows: lines.slice(2, end).map((l) => cut(l, starts)) }, used: closed ? end + 1 : end };
  }
  if (!DASH_COLUMNS.test(lines[0] ?? "")) return null;
  const starts = columns(lines[0]);
  let close = 1;
  while (close < lines.length && !DASH_COLUMNS.test(lines[close])) {
    // Two blank lines in a row: no closing line is coming.
    if (!lines[close].trim() && !lines[close + 1]?.trim()) return null;
    close++;
  }
  if (close >= lines.length) return null;
  const body = lines.slice(1, close);
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body.at(-1)!.trim()) body.pop();
  if (!body.length) return null;
  const multiline = body.some((l) => !l.trim());
  const groups: string[][] = [];
  for (const l of body) {
    if (!l.trim()) groups.push([]);
    else if (!multiline || !groups.length) groups.push([l]);
    else groups.at(-1)!.push(l);
  }
  const filled = groups.filter((g) => g.length);
  const rows = filled.map((g) => {
    const parts = g.map((l) => cut(l, starts));
    return starts.map((_, i) => parts.map((p) => p[i]).filter(Boolean).join(" "));
  });
  // A web page's table without header cells comes out with its header as the first row: one line,
  // every column named, no figures ("Event  Venue  Date  Time"), over rows of several lines.
  const named = multiline && rows.length > 1 && filled[0].length === 1 && rows[0].every((c) => c && !/\d/.test(c));
  return { table: { head: named ? rows[0] : null, rows: named ? rows.slice(1) : rows }, used: close + 1 };
}

/** A line with words set apart by runs of spaces: laid out in columns. */
const SPACED = /\S {2,}\S/;

/**
 * Preformatted text at the start of `lines` (a calendar, a timetable): how many lines it takes,
 * or 0. It is one or more indented chunks (separated by single blank lines), each with at least
 * two lines laid out with runs of spaces; plain indented prose and tables are not.
 */
export function preformattedLines(lines: string[]): number {
  let used = 0;
  let i = 0;
  for (;;) {
    let end = i;
    while (end < lines.length && lines[end].trim()) end++;
    const chunk = lines.slice(i, end);
    const fits =
      chunk.length >= 2 &&
      chunk.every((l) => /^[ \t]/.test(l) && !/^\s*[+|]/.test(l) && !DASH_COLUMNS.test(l)) &&
      chunk.filter((l) => SPACED.test(l.trim())).length >= 2;
    if (!fits) return used;
    used = end;
    // One blank line, then the next chunk may carry on the same block.
    if (end + 1 < lines.length && !lines[end].trim() && lines[end + 1].trim()) i = end + 1;
    else return used;
  }
}
