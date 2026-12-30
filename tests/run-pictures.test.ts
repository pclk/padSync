import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetPictures, hasRunPictures, withoutPictures, withPictures } from "@/lib/run-pictures";

// A course page's pictures, put back in before it's shown or saved (src/lib/run-pictures.ts).

const id = (n: number) => n.toString(16).padStart(32, "0");
const page = (...ns: number[]) => ns.map((n) => `<img src="#picture-${id(n)}" alt="${n}">`).join("");
let asked: string[][];
let server: Map<string, { mime: string; data: string }>;

beforeEach(() => {
  forgetPictures();
  asked = [];
  server = new Map(Array.from({ length: 5 }, (_, n) => [id(n), { mime: "image/webp", data: `QUJD${n}` }]));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const ids = new URL(url, "http://x").searchParams.get("ids")!.split(",");
    asked.push(ids);
    // Two to an answer, as when they're large.
    return new Response(JSON.stringify({ pictures: Object.fromEntries(ids.filter((i) => server.has(i)).slice(0, 2).map((i) => [i, server.get(i)])) }));
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("puts every picture in, asking again for those one answer had no room for", async () => {
  const html = await withPictures("job1", page(0, 1, 2, 1));
  expect(html).toBe([0, 1, 2, 1].map((n) => `<img src="data:image/webp;base64,QUJD${n}" alt="${n}">`).join(""));
  expect(asked).toEqual([[id(0), id(1), id(2)], [id(2)]]);
  // Kept for the page the preview becomes.
  await withPictures("job1", page(2, 3));
  expect(asked.at(-1)).toEqual([id(3)]);
  expect(await withPictures("job1", "<p>None</p>")).toBe("<p>None</p>");
  expect(asked).toHaveLength(3);
});

it("fails rather than save a page with one missing", async () => {
  await expect(withPictures("job1", page(1, 9))).rejects.toThrow("no longer on the server");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  await expect(withPictures("job1", page(4))).rejects.toThrow("HTTP 500");
});

it("shares overlapping batches even when the first response only fits part of a page", async () => {
  const [preview, retry, save] = await Promise.all([
    withPictures("job1", page(0, 1, 2)),
    withPictures("job1", page(0, 1, 2)),
    withPictures("job1", page(2, 3)),
  ]);
  expect(retry).toBe(preview);
  expect(preview).toContain("QUJD2");
  expect(save).toContain("QUJD2");
  expect(save).toContain("QUJD3");
  expect(asked.filter(ids => ids.includes(id(0)))).toHaveLength(1);
  expect(asked.filter(ids => ids.includes(id(2)))).toHaveLength(2);
});

it("releases failed downloads and keeps in-flight lookups scoped to their run", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 500 }));
  const requests = await Promise.allSettled([
    withPictures("job1", page(0)), withPictures("job1", page(0)), withPictures("job2", page(0)),
  ]);
  expect(requests.map(r => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
  forgetPictures();
  expect(await withPictures("job1", page(0))).toContain("QUJD0");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("shows the words while they load", () => {
  expect(hasRunPictures(page(1))).toBe(true);
  expect(hasRunPictures(withoutPictures(page(1)))).toBe(false);
  expect(withoutPictures(page(1))).toContain('alt="1"');
});
