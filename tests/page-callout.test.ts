// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { calloutAnchor, dismissAllPageCallouts, parsePageCallout, showPageCallout } from "@/lib/page-callout";

// A card over the student's open page (src/lib/page-callout.ts): from a checked frame, beside its
// concept, outside the page's flow — so opening and dismissing it moves nothing on the page.

const frame = { t: "page_callout", id: "c1", sectionId: "s1", conceptId: "C5.1", anchor: "C5.1", badgeText: "This is the transitivity step" };
const page = () => {
  document.body.innerHTML = `<div id="section-s1"><div data-html-page class="html-page"><section data-concept="C5.1"><p>Equivalence</p><p>Proof…</p></section></div></div>`;
  return document.querySelector(".html-page") as HTMLElement;
};
afterEach(() => dismissAllPageCallouts());

describe("the frame", () => {
  it("keeps only what padSync shows, as text", () => {
    expect(parsePageCallout(frame)).toMatchObject({ id: "c1", anchor: "C5.1" });
    expect(parsePageCallout({ ...frame, t: "ink" })).toBeNull();
    expect(parsePageCallout({ ...frame, anchor: '"] , script' })).toBeNull();
    expect(parsePageCallout({ ...frame, badgeText: " " })).toBeNull();
    expect(parsePageCallout({ ...frame, badgeText: "x".repeat(500) })!.badgeText).toHaveLength(140);
    expect(parsePageCallout({ ...frame, figure: { jobId: "j1", path: "../../secret.png" } })!.figure).toBeUndefined();
    expect(parsePageCallout({ ...frame, figure: { jobId: "j1", path: `visual/${"a".repeat(64)}.png` } })!.figure).toEqual({ jobId: "j1", path: `visual/${"a".repeat(64)}.png` });
  });
});

describe("the card", () => {
  it("floats outside the page, shows its text as text, and leaves the page untouched", () => {
    const html = page();
    const before = { markup: html.innerHTML, height: html.scrollHeight, doc: document.documentElement.scrollHeight };
    const dismiss = showPageCallout(document, parsePageCallout({ ...frame, badgeText: "<img src=x onerror=alert(1)> careful" })!);
    const card = document.querySelector("[data-page-callout]") as HTMLElement;
    expect(card.parentElement).toBe(document.body);
    expect(html.contains(card)).toBe(false);
    expect(card.style.position).toBe("fixed");
    expect(card.querySelector("img")).toBeNull();
    expect(card.textContent).toContain("<img src=x onerror=alert(1)> careful");
    expect(html.innerHTML).toBe(before.markup);
    expect(html.scrollHeight - before.height).toBe(0);
    expect(calloutAnchor(document, frame)).toBe(document.querySelector('[data-concept="C5.1"]'));
    dismiss();
    expect(document.querySelector("[data-page-callout]")).toBeNull();
    expect(html.innerHTML).toBe(before.markup);
    expect(document.documentElement.scrollHeight - before.doc).toBe(0);
  });

  it("replaces an older card for the same place, and closes with its button", () => {
    page();
    showPageCallout(document, parsePageCallout(frame)!);
    showPageCallout(document, parsePageCallout({ ...frame, id: "c2", badgeText: "newer" })!);
    expect(document.querySelectorAll("[data-page-callout]")).toHaveLength(1);
    (document.querySelector("[data-page-callout] button") as HTMLButtonElement).click();
    expect(document.querySelector("[data-page-callout]")).toBeNull();
  });
});

// Real layout (jsdom has none): in Chromium, the page's height is the same to the pixel with the card open.
const chromePath = (() => {
  try {
    const dir = join(process.env.HOME ?? "", "Library/Caches/ms-playwright");
    if (process.env.CHROME && existsSync(process.env.CHROME)) return process.env.CHROME;
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
})();
describe.skipIf(!chromePath || !!process.env.CI)("in a browser", () => {
  it("opening and dismissing a callout changes .html-page's height by 0 px", async () => {
    const { chromium } = await import("playwright-core");
    const { chrome } = await import("../scripts/two-device/devices.mjs");
    const browser = await chromium.launch({ executablePath: chrome(), headless: true });
    try {
      const p = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      await p.setContent(`<html><body style="margin:0"><div id="section-s1"><div class="html-page" style="width:800px"><section data-concept="C5.1"><h2>Equivalence relations</h2>${"<p>Line of the proof.</p>".repeat(40)}</section></div></div></body></html>`);
      const js = ts.transpileModule(readFileSync(join(__dirname, "../src/lib/page-callout.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
      await p.addScriptTag({ type: "module", content: `${js}\nwindow.__callout = { showPageCallout, parsePageCallout, dismissPageCallout };` });
      await p.waitForFunction(() => !!(window as unknown as { __callout?: unknown }).__callout);
      const measure = () => p.evaluate(() => ({ page: (document.querySelector(".html-page") as HTMLElement).getBoundingClientRect().height, doc: document.documentElement.scrollHeight, p: (document.querySelectorAll("p")[10] as HTMLElement).getBoundingClientRect().top }));
      const before = await measure();
      await p.evaluate((f) => {
        const w = window as unknown as { __callout: { showPageCallout: (d: Document, f: unknown) => void; parsePageCallout: (f: unknown) => unknown } };
        w.__callout.showPageCallout(document, w.__callout.parsePageCallout(f));
      }, frame);
      const open = await measure();
      const box = await p.evaluate(() => (document.querySelector("[data-page-callout]") as HTMLElement).getBoundingClientRect().width);
      await p.evaluate(() => (window as unknown as { __callout: { dismissPageCallout: (id: string) => void } }).__callout.dismissPageCallout("c1"));
      const after = await measure();
      expect(box).toBeGreaterThan(0);
      expect(open.page - before.page).toBe(0);
      expect(open.doc - before.doc).toBe(0);
      expect(open.p - before.p).toBe(0);
      expect(after).toEqual(before);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe("figures in the chat", () => {
  it("are cards from checked blocks, kept out of the text and out of speech", async () => {
    const { splitFigures } = await import("@/lib/figures");
    const { speakable } = await import("../bridge/speech-text");
    const img = `visual/${"c".repeat(64)}.png`;
    const reply = `Here's the step.\n\`\`\`padsync-figure\n${JSON.stringify({ title: "Chain rule <b>", image: img, width: 400, height: 300, cite: "c1" })}\n\`\`\`\nSee the arrow.`;
    const { text, figures } = splitFigures(reply);
    expect(text).toBe("Here's the step.\nSee the arrow.");
    expect(figures).toEqual([{ title: "Chain rule <b>", image: img, width: 400, height: 300, cite: "c1" }]);
    expect(splitFigures("```padsync-figure\n" + JSON.stringify({ title: "x", image: "../../etc/passwd" }) + "\n```").figures).toEqual([]);
    expect(splitFigures("```padsync-figure\n{\"ti").figures).toEqual([]);
    expect(speakable(reply)).not.toMatch(/padsync-figure|visual\//);
  });

  it("loads a figure only as a PNG result file of its job", async () => {
    const { figureUrl } = await import("@/lib/page-callout");
    const path = `visual/${"d".repeat(64)}.png`;
    const job = (files: unknown[]) => (async () => ({ ok: true, json: async () => ({ job: { resultFiles: files } }) })) as unknown as typeof fetch;
    expect(await figureUrl({ jobId: "j", path }, job([{ path, mime: "image/png", base64: "iVBORw0K" }]))).toBe("data:image/png;base64,iVBORw0K");
    expect(await figureUrl({ jobId: "j", path }, job([{ path, mime: "text/plain", text: "<svg onload=x>" }]))).toBeNull();
    expect(await figureUrl({ jobId: "j", path }, job([{ path, mime: "image/png", base64: "\"><script>" }]))).toBeNull();
  });
});
