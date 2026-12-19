// PDF numbers are one-based and always refer to the original document.
export function pageNumbers(input: string, last = 100_000) {
  const numbers = new Set<number>();
  if (typeof input !== "string" || input.length > 512) throw new Error("Use PDF pages such as 3-8, 12.");
  for (const part of input.split(",")) {
    const m = /^\s*(\d{1,6})(?:\s*[-–]\s*(\d{1,6}))?\s*$/.exec(part);
    if (!m || +m[1] < 1 || +(m[2] ?? m[1]) < +m[1]) throw new Error("Use PDF pages such as 3-8, 12.");
    const end = +(m[2] ?? m[1]);
    if (end > last || end > 100_000) throw new Error("Page " + end + " is outside this PDF.");
    for (let n = +m[1]; n <= end; n++) numbers.add(n);
  }
  return numbers;
}

export function pageRanges(input: string) {
  return formatPageNumbers(pageNumbers(input));
}

export function formatPageNumbers(numbers: Iterable<number>) {
  const pages = [...new Set(numbers)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i];
    while (pages[i + 1] === pages[i] + 1) i++;
    ranges.push(start === pages[i] ? String(start) : start + "-" + pages[i]);
  }
  return ranges.join(",");
}
