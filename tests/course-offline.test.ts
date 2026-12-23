// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answer, buildQueue, cardStates, liveCards } from "@/lib/cards";
import { downloadCourseOffline, inspectCourseReadiness, webPdfs, type PdfStoreAdapter } from "@/lib/course-offline";
import { db } from "@/lib/db";
import { storedPdfs } from "@/lib/pdf";
import { newEntity, putEntities } from "@/lib/store";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn(), syncOnce: vi.fn(async () => false) }));

// A course downloaded for offline study (FT-015): readiness from what this device holds, a
// download that skips and names what it can't get, retries only that, notices a PDF added later,
// stops cleanly when storage runs out, and leaves notebooks and cards usable with no network.

const COURSE = "course1";
const folder = (id: string, name: string, parent?: string) => newEntity("folder", id, "", { name, createdAt: 0, ...(parent ? { folderId: parent } : {}) }, id);
const notebook = (id: string, title: string, folderId: string) => newEntity("notebook", id, "", { title, createdAt: 0, folderId }, id);
const pdfPage = (id: string, nb: string, documentId: string, name: string, page = 1) =>
  newEntity("section", nb, "", { order: page, blocks: [], template: "plain", createdAt: 0, minHeight: 800, pdf: { documentId, name, page, height: 800 } }, id);

/** PDFs on "this device", fetched from a fake server where some fail. */
function fakePdfs(fail: Record<string, Error> = {}) {
  const kept = new Set<string>();
  const fetched: string[] = [];
  const adapter: PdfStoreAdapter = {
    has: async (ids) => new Set(ids.filter((id) => kept.has(id))),
    fetch: async (id) => {
      fetched.push(id);
      if (fail[id]) throw fail[id];
      kept.add(id);
    },
  };
  return { adapter, kept, fetched, fail };
}

async function seed() {
  await putEntities([
    folder(COURSE, "MA1521"), folder("weeks", "Weeks", COURSE), folder("other", "Other"),
    notebook("nb1", "Lecture 1", COURSE), notebook("nb2", "Lecture 2", "weeks"), notebook("nb3", "Not in the course", "other"),
    pdfPage("s1", "nb1", "doc-a", "lecture1.pdf"), pdfPage("s2", "nb1", "doc-a", "lecture1.pdf", 2),
    pdfPage("s3", "nb2", "doc-b", "lecture2.pdf"), pdfPage("s4", "nb2", "doc-shared", "formulae.pdf", 2),
    pdfPage("s5", "nb3", "doc-z", "elsewhere.pdf"),
    newEntity("card", COURSE, "", { front: "Q1", back: "A1", createdAt: 1 }, "c1"),
    newEntity("card", "nb1", "", { front: "Q2", back: "A2", createdAt: 2 }, "c2"),
    newEntity("card", "nb3", "", { front: "Other", back: "x", createdAt: 3 }, "c3"),
  ]);
}

beforeEach(async () => {
  await db.entities.clear();
  await db.meta.clear();
  await seed();
});

describe("readiness", () => {
  it("includes the scanned PDF originals below 50 MB once per fingerprint", async () => {
    const { adapter, fetched } = fakePdfs();
    const source = (path: string, size: number, hash: string, state = "new") =>
      newEntity("source", COURSE, "", { path, name: path, origin: "folder", state, size, fingerprint: hash.repeat(64) });
    await putEntities([source("L1.PDF", 49_999_999, "a"), source("Again.pdf", 49_999_999, "a"),
      source("L2.pdf", 49_999_999, "b"), source("Book.pdf", 50_000_000, "c"), source("Gone.pdf", 123, "d", "deleted"),
      source("Audio.mp3", 345, "e")]);
    const r = await downloadCourseOffline(COURSE, { pdfs: adapter });
    expect(r.pdfsTotal).toBe(5);
    expect(fetched.filter(id => id.startsWith("source-")).sort()).toEqual(["source-" + "a".repeat(64), "source-" + "b".repeat(64)]);
  });


  it("counts the course's notebooks, PDFs (each once) and cards, and nothing outside it", async () => {
    const { adapter } = fakePdfs();
    const r = await inspectCourseReadiness(COURSE, { pdfs: adapter });
    expect(r).toMatchObject({ status: "not_downloaded", notebooksTotal: 2, notebooksReady: 2, pdfsTotal: 3, pdfsReady: 0, cardsTotal: 2 });
    expect(r.missingPdfs.map((m) => [m.name, m.notebookTitle])).toEqual([["lecture1.pdf", "Lecture 1"], ["formulae.pdf", "Lecture 2"], ["lecture2.pdf", "Lecture 2"]]);
  });
});

describe("downloading a course", () => {
  it("gets every PDF and is ready", async () => {
    const { adapter, fetched } = fakePdfs();
    const progress: number[] = [];
    const sync = vi.fn(async () => {});
    const r = await downloadCourseOffline(COURSE, { pdfs: adapter, sync, onProgress: (p) => progress.push(p.done) });
    expect(sync).toHaveBeenCalledOnce();
    expect(fetched.sort()).toEqual(["doc-a", "doc-b", "doc-shared"]);
    expect(r).toMatchObject({ status: "ready", pdfsReady: 3, missingPdfs: [] });
    expect(progress.at(-1)).toBe(3);
    expect(r.downloadedAt).toBeGreaterThan(0);
  });

  it("names the PDF it couldn't get, and a retry fetches only that", async () => {
    const pdfs = fakePdfs({ "doc-b": new Error("PDF unavailable") });
    const partial = await downloadCourseOffline(COURSE, { pdfs: pdfs.adapter });
    expect(partial.status).toBe("partial");
    expect(partial.pdfsReady).toBe(2);
    expect(partial.missingPdfs).toEqual([{ documentId: "doc-b", name: "lecture2.pdf", notebookId: "nb2", notebookTitle: "Lecture 2", reason: "PDF unavailable" }]);
    // Checked again later (a reopen): still partial, still named.
    expect((await inspectCourseReadiness(COURSE, { pdfs: pdfs.adapter })).missingPdfs.map((m) => m.documentId)).toEqual(["doc-b"]);
    delete pdfs.fail["doc-b"];
    pdfs.fetched.length = 0;
    const retried = await downloadCourseOffline(COURSE, { pdfs: pdfs.adapter });
    expect(pdfs.fetched).toEqual(["doc-b"]);
    expect(retried.status).toBe("ready");
  });

  it("goes from ready to partial when the course gains a PDF, naming it", async () => {
    const { adapter } = fakePdfs();
    await downloadCourseOffline(COURSE, { pdfs: adapter });
    await putEntities([notebook("nb4", "Lecture 3", COURSE), pdfPage("s6", "nb4", "doc-c", "lecture3.pdf")]);
    const r = await inspectCourseReadiness(COURSE, { pdfs: adapter });
    expect(r.status).toBe("partial");
    expect(r.missingPdfs.map((m) => [m.name, m.notebookTitle])).toEqual([["lecture3.pdf", "Lecture 3"]]);
  });

  it("stops when storage runs out, naming everything left", async () => {
    const { adapter, fetched } = fakePdfs({ "doc-shared": new DOMException("full", "QuotaExceededError") });
    const r = await downloadCourseOffline(COURSE, { pdfs: adapter });
    // In order (Lecture 1's, then Lecture 2's by name): the third is never tried.
    expect(fetched).toEqual(["doc-a", "doc-shared"]);
    expect(r.missingPdfs.map((m) => [m.documentId, m.reason])).toEqual([["doc-shared", "This device's storage is full"], ["doc-b", "This device's storage is full"]]);
  });

  it("keeps what it got when cancelled", async () => {
    const controller = new AbortController();
    const pdfs = fakePdfs();
    const fetch = pdfs.adapter.fetch;
    pdfs.adapter.fetch = async (id, signal) => { await fetch(id, signal); controller.abort(); };
    const r = await downloadCourseOffline(COURSE, { pdfs: pdfs.adapter, signal: controller.signal });
    expect(pdfs.fetched).toHaveLength(1);
    expect(r.status).toBe("partial");
    expect(r.pdfsReady).toBe(1);
  });

  it("names a PDF still only on another device, and gets it once that device sends it", async () => {
    await putEntities([pdfPage("s7", "nb1", "local-xyz", "scan.pdf", 3)]);
    const only = "This PDF is only on the device that imported it";
    const r = await downloadCourseOffline(COURSE, { pdfs: fakePdfs({ "local-xyz": new Error(only) }).adapter });
    expect(r.missingPdfs.find((m) => m.documentId === "local-xyz")?.reason).toBe(only);
    const { adapter, fetched } = fakePdfs();
    const later = await downloadCourseOffline(COURSE, { pdfs: adapter });
    expect(fetched).toContain("local-xyz");
    expect(later.status).toBe("ready");
  });
});

describe("the browser's PDF cache, and studying offline", () => {
  const PDF = new TextEncoder().encode("%PDF-1.4 fake");
  const sha = createHash("sha256").update(PDF).digest("hex");

  it("downloads, checks and keeps PDFs; then works with the network gone", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/pdfs?id=")) {
        const id = decodeURIComponent(url.split("=")[1]);
        return id === "doc-b" ? Response.json({ error: "PDF unavailable" }, { status: 404 }) : Response.json({ url: `https://r2/${id}`, size: PDF.length, sha256: sha });
      }
      return new Response(PDF);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const bytes: { name?: string; loaded: number; total: number }[] = [];
      const r = await downloadCourseOffline(COURSE, { pdfs: webPdfs(), onProgress: (p) => p.bytes && bytes.push({ name: p.current, ...p.bytes }) });
      expect(r.status).toBe("partial");
      // Each PDF says how much of it has arrived, ending at its whole size (performance plan 2.5).
      expect(bytes.length).toBeGreaterThan(0);
      const last = bytes.filter((b) => b.name === bytes[0].name).at(-1)!;
      expect(last.loaded).toBe(last.total);
      expect(r.missingPdfs.map((m) => [m.name, m.reason])).toEqual([["lecture2.pdf", "PDF unavailable"]]);
      expect(await storedPdfs(["doc-a", "doc-b", "doc-shared"])).toEqual(new Set(["doc-a", "doc-shared"]));

      // Offline: every request fails. Readiness, the notebook's pages and the cards still read, and a review saves.
      vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
      expect((await inspectCourseReadiness(COURSE, { pdfs: webPdfs() })).pdfsReady).toBe(2);
      expect(await db.meta.get("pdf-bytes:doc-a")).toBeTruthy();
      const cards = (await liveCards()).filter((c) => c.notebookId === COURSE || c.notebookId === "nb1");
      const { queue } = buildQueue(cards, await cardStates(), Date.now(), 20);
      expect(queue.length).toBe(2);
      await answer(queue[0], 3);
      const state = [...(await cardStates()).values()].find((st) => st.parentId === queue[0].card.id);
      expect(state?.dirty).toBe(1);
      expect((await inspectCourseReadiness(COURSE, { pdfs: webPdfs() })).cardsReady).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
