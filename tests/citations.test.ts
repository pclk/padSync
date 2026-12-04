// @vitest-environment jsdom
import { act, createElement, useEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anchorForQuote, CITATION_EVENT, citationsBlock, markCitations, parseAnchor, placeInCite, resolveAnchor, splitCitations, type CitationAnchor, type CitationRequest, type ResolveEnv } from "@/lib/citations";
import type { Turn } from "@/lib/chat-types";

// Citations that open at their source (FT-017): anchors parsed from untrusted JSON, a reply's
// `[cite:id]` tokens turned into chips, the anchor of a quote from the course's Reference page,
// how each kind resolves (and why it can't), and the viewer's reference when it can't.

vi.mock("@/lib/lectern", async (original) => ({ ...(await original<typeof import("@/lib/lectern")>()), useLecternHost: () => [{ status: "offline" }, () => {}] }));
vi.mock("@/lib/pdf", () => ({ openPdf: vi.fn(), pdfEngine: vi.fn(), storedPdfs: async () => new Set<string>() }));
vi.mock("@/lib/db", () => ({ db: { entities: { get: async () => undefined } }, deviceKind: () => "desktop" }));
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: () => undefined }));
vi.mock("@/lib/study", () => ({ noteTurn: vi.fn(), startStudyRecorder: () => () => {} }));

const pdf: CitationAnchor = { kind: "pdf", sourceId: "src-notes", course: "MA1521", path: "Week 9/L09 notes.pdf", page: 14, region: { x: 0.1, y: 0.2, w: 0.5, h: 0.1 }, label: "L09 notes.pdf, p. 14", quote: "A relation is symmetric when…" };
const slide: CitationAnchor = { kind: "slide", documentId: "doc-slides", slide: 7, label: "L09 slides, slide 7" };
const recording: CitationAnchor = { kind: "recording", sourceId: "src-rec", module: "MA1521", recordingId: "rec-9", t: 754, label: "Lecture 9 at 12:34" };

describe("anchors", () => {
  it("parses each kind, keeps regions in [0, 1], and refuses what can't be an anchor", () => {
    expect(parseAnchor(pdf)).toEqual(pdf);
    expect(parseAnchor({ ...pdf, region: { x: -1, y: 0.5, w: 2, h: 0.1 } })).toMatchObject({ region: { x: 0, y: 0.5, w: 1, h: 0.1 } });
    expect(parseAnchor(slide)).toEqual(slide);
    expect(parseAnchor({ ...recording, t: "754" })).toEqual(recording);
    expect(parseAnchor({ kind: "section", notebookId: "nb", sectionId: "s1", label: "Week 5 · Relations" })).toMatchObject({ kind: "section" });
    expect(parseAnchor({ kind: "pdf", page: 0, label: "x" })).toBeNull();
    expect(parseAnchor({ kind: "pdf", page: 3 })).toBeNull(); // no label
    expect(parseAnchor({ kind: "recording", module: "m", t: 3, label: "x" })).toBeNull();
    expect(parseAnchor({ kind: "javascript", label: "x" })).toBeNull();
  });

  it("splits a reply's citations block off and keeps the valid anchors by id", () => {
    const out = `Symmetry isn't given [cite:c1]; see the slide [cite:c2].\n\n${citationsBlock({ c1: pdf, c2: slide, bad: { kind: "pdf" } as unknown as CitationAnchor })}`;
    const { text, anchors } = splitCitations(out);
    expect(text).toBe("Symmetry isn't given [cite:c1]; see the slide [cite:c2].");
    expect([...anchors.keys()]).toEqual(["c1", "c2"]);
    // Still being written: hidden, nothing parsed.
    expect(splitCitations("Hi [cite:c1]\n```padsync-citations\n{\"c1\": {\"ki").anchors.size).toBe(0);
  });

  it("reads the place a citation's text names", () => {
    expect(placeInCite("L09 notes.pdf, p. 14")).toEqual({ page: 14 });
    expect(placeInCite("Week 3 slides, slide 7")).toEqual({ slide: 7 });
    expect(placeInCite("Lecture 9 at 12:34")).toEqual({ t: 754 });
    expect(placeInCite("Lecture 9 at 1:02:03")).toEqual({ t: 3723 });
  });

  it("finds a Reference quote's source, page and lecture moment", () => {
    const body = `<section data-concept="C9.1"><figure class="quote" data-source="src-notes" data-unit="u1"><blockquote>A relation R on A is symmetric when xRy implies yRx for all x, y.</blockquote><figcaption>L09 notes.pdf, p. 14</figcaption></figure>
      <figure class="quote lecture" data-source="src-rec" data-unit="u2" data-t="754"><blockquote>So symmetric means you can always go back the other way.</blockquote><figcaption>Lecture 9 · <span class="watch" data-watch="/watch/MA1521/rec-9?t=754">▶ Lecture 9 · 12:34</span></figcaption></figure>
      <figure class="fig" data-source="src-deck" data-unit="u3"><blockquote>Equivalence classes partition the set into disjoint blocks.</blockquote><figcaption>L09 slides.pptx, slide 7</figcaption></figure></section>`;
    const sources = [{ id: "src-notes", path: "Week 9/L09 notes.pdf" }, { id: "src-rec", path: "Recordings/L09.mp4" }, { id: "src-deck", path: "Week 9/L09 slides.pptx" }];
    expect(anchorForQuote("a relation R on A is symmetric when xRy implies yRx", "L09 notes.pdf, p. 14", [body], { course: "MA1521", sources }))
      .toMatchObject({ kind: "pdf", sourceId: "src-notes", course: "MA1521", path: "Week 9/L09 notes.pdf", page: 14, label: "L09 notes.pdf, p. 14" });
    expect(anchorForQuote("you can always go back the other way", undefined, [body], { course: "MA1521", sources }))
      .toMatchObject({ kind: "recording", module: "MA1521", recordingId: "rec-9", t: 754 });
    expect(anchorForQuote("Equivalence classes partition the set", "L09 slides.pptx, slide 7", [body], { course: "MA1521", sources }))
      .toMatchObject({ kind: "slide", slide: 7, path: "Week 9/L09 slides.pptx" });
    expect(anchorForQuote("not in the reference at all, anywhere", "x", [body], { sources })).toBeNull();
  });
});

describe("resolving", () => {
  const env = (o: Partial<ResolveEnv> = {}): ResolveEnv => ({ sourceState: () => "live", pdfCached: () => false, bridge: true, sectionExists: () => true, ...o });
  it("opens each kind where it can, and says why when it can't", () => {
    expect(resolveAnchor(pdf, env())).toEqual({ status: "ready", via: "bridge-file" });
    expect(resolveAnchor(pdf, env({ bridge: false })).status).toBe("unavailable");
    expect(resolveAnchor(pdf, env({ sourceState: () => "deleted" }))).toEqual({ status: "unavailable", reason: "The source was removed from the course." });
    expect(resolveAnchor(slide, env({ pdfCached: () => true }))).toEqual({ status: "ready", via: "cached-pdf" });
    expect(resolveAnchor(slide, env()).status).toBe("unavailable");
    expect(resolveAnchor(recording, env())).toEqual({ status: "ready", via: "recording" });
    expect((resolveAnchor(recording, env({ bridge: false })) as { reason: string }).reason).toMatch(/bridge/);
    expect(resolveAnchor({ kind: "section", notebookId: "nb", sectionId: "s", label: "x" }, env({ sectionExists: () => false })).status).toBe("unavailable");
  });
});

let host: HTMLDivElement;
let root: Root;
const render = async (node: ReactNode) => act(async () => root.render(node));
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("in a reply, and beside it", () => {
  it("makes chips of the tokens; one opens the source beside the reply, Back returns with it as it was", async () => {
    const { Message } = await import("@/components/chat/Message");
    const { CitationViewer } = await import("@/components/CitationViewer");
    const output = `Your step 3 assumes symmetry [cite:c1], which the definition doesn't give. The lecturer says so at [cite:c2].\n\n${citationsBlock({ c1: pdf, c2: recording })}`;
    const turn: Turn = {
      jobId: "j1", turn: 1, question: "Check this", output, outputOffset: 0, context: null, attachments: [], agent: "claude", options: {},
      status: "done", error: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:01.000Z", finishedAt: "2026-12-01T00:00:01.000Z", resultFiles: [], rev: 1,
    } as Turn;
    // What ChatPanel does: the viewer over the chat, which stays mounted underneath.
    function Host() {
      const [citing, setCiting] = useState<CitationAnchor | null>(null);
      useEffect(() => {
        const open = (e: Event) => setCiting((e as CustomEvent<CitationRequest>).detail.anchor);
        window.addEventListener(CITATION_EVENT, open);
        return () => window.removeEventListener(CITATION_EVENT, open);
      }, []);
      return createElement("div", null,
        createElement("div", { "data-chat": true, style: { overflow: "auto" } }, createElement(Message, { turn, notebookId: "nb", sections: [], last: true, action: () => {}, edit: async () => {}, fork: async () => {}, queued: false, modelLabel: "Claude", accounts: [], cost: null })),
        citing && createElement(CitationViewer, { anchor: citing, onBack: () => setCiting(null), backLabel: "Back to the answer" }));
    }
    await render(createElement(Host));
    const chips = [...host.querySelectorAll<HTMLButtonElement>("button[data-cite]")];
    expect(chips.map((c) => c.textContent)).toEqual(["L09 notes.pdf, p. 14", "Lecture 9 at 12:34"]);
    expect(host.textContent).not.toContain("padsync-citations");
    const chat = host.querySelector<HTMLElement>("[data-chat]")!;
    const message = chat.firstElementChild;
    await act(async () => { chips[0].click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    // The bridge is off: the reference in full, with why.
    const viewer = host.querySelector("[data-citation-viewer]")!;
    expect(viewer.getAttribute("data-citation-viewer")).toBe("pdf");
    const unavailable = host.querySelector("[data-citation-unavailable]")!;
    expect(unavailable.textContent).toContain("L09 notes.pdf, p. 14");
    expect(unavailable.textContent).toContain("A relation is symmetric when…");
    expect(unavailable.textContent).toMatch(/start padSync's bridge/);
    // The reply underneath is the same element, chips and all.
    expect(chat.firstElementChild).toBe(message);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-citation-back]")!.click(); });
    expect(host.querySelector("[data-citation-viewer]")).toBeNull();
    expect(chat.firstElementChild).toBe(message);
    expect(host.querySelectorAll("button[data-cite]")).toHaveLength(2);
  });

  it("leaves tokens without an anchor as written, and not inside code", () => {
    const div = document.createElement("div");
    div.innerHTML = "<p>See [cite:c1] and [cite:zz].</p><pre><code>[cite:c1]</code></pre>";
    const made = markCitations(div, new Map([["c1", pdf]]));
    expect(made).toHaveLength(1);
    expect(div.querySelector("p")!.textContent).toBe("See L09 notes.pdf, p. 14 and [cite:zz].");
    expect(div.querySelector("code")!.textContent).toBe("[cite:c1]");
  });
});
