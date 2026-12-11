import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessHub, type HarnessDeps, type PageCalloutFrame } from "../bridge/harness";
import { harnessGuide, sortedTools } from "../bridge/harness-tools";
import { resolvePolicy } from "../bridge/subagent-policy";
import { assetIdOf } from "../bridge/visual-compiler";

// The figure tools a lead gets in a course's chat (bridge/harness.ts → visual-compiler.ts): list and
// look at the course's PDFs, make an annotated figure returned with the answer, point at the page.

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function setup(o: { course?: boolean; connected?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "padsync-hv-"));
  const courseDir = join(root, "MA1521");
  mkdirSync(join(courseDir, "Lectures"), { recursive: true });
  writeFileSync(join(courseDir, "Lectures", "L3.pdf"), "%PDF fake");
  const dir = join(root, "job");
  mkdirSync(dir);
  const sent: PageCalloutFrame[] = [];
  const runs: string[][] = [];
  const deps: HarnessDeps = {
    run: async () => ({ status: "done", output: "" }), usage: () => [], report: async () => ({}), followUp: async () => {}, log: () => {},
    visual: {
      run: async (args) => {
        runs.push(args);
        writeFileSync(args[args.length - 1], PNG);
        return JSON.stringify({ width: 1, height: 1, pageWidth: 595, pageHeight: 842 });
      },
      callout: (f) => (o.connected === false ? false : (sent.push(f), true)),
    },
  };
  const hub = new HarnessHub(deps);
  const open = () => hub.open({ jobId: "job1", dir, leadAgent: "claude", policy: resolvePolicy([], null), webSearch: false, signal: new AbortController().signal, notebookId: "nb1", ...(o.course === false ? {} : { course: { code: "MA1521", dir: courseDir } }) });
  return { hub, open, sent, runs };
}

describe("the figure tools", () => {
  it("lists the course's PDFs, and looks at a page as a picture", async () => {
    const { hub, open, runs } = setup();
    const { session } = await open();
    const list = await hub.call(session, "inspect_pdf_page", {});
    expect(JSON.parse(list.text).pdfs).toEqual([{ assetId: assetIdOf("Lectures/L3.pdf"), path: "Lectures/L3.pdf" }]);
    const page = await hub.call(session, "inspect_pdf_page", { assetId: assetIdOf("Lectures/L3.pdf"), page: 2 });
    expect(page.images).toEqual([{ mime: "image/png", base64: PNG.toString("base64") }]);
    expect(runs[0].slice(0, 3)).toEqual(["crop", expect.stringMatching(/L3\.pdf$/), "2"]);
    await expect(hub.call(session, "inspect_pdf_page", { assetId: "../../etc/passwd" })).rejects.toThrow(/No asset/);
  });

  it("makes a figure: a picture to check, a padsync-figure block, and files returned with the answer", async () => {
    const { hub, open } = setup();
    const { session } = await open();
    const r = await hub.call(session, "crop_and_annotate_figure", { sourceKind: "pdf", assetId: assetIdOf("Lectures/L3.pdf"), page: 1, cropBox: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, title: "The chain rule", annotations: [{ kind: "arrow", from: [0.9, 0.9], to: [0.5, 0.5], color: "red", label: "inner function" }] });
    expect(r.images?.[0].mime).toBe("image/png");
    const block = JSON.parse(/```padsync-figure\n(.*)\n```/.exec(r.text)![1]);
    expect(block).toMatchObject({ title: "The chain rule", image: expect.stringMatching(/^visual\/[0-9a-f]{64}\.png$/) });
    expect(session.made.map((f) => f.path)).toEqual([block.image, expect.stringMatching(/^visual\/[0-9a-f]{64}\.svg$/), "visual/visual-annotation.json"]);
    expect(await hub.call(session, "crop_and_annotate_figure", { sourceKind: "video", assetId: "x" })).toMatchObject({ isError: true });
  });

  it("points at the page through the room, with a figure only from this turn", async () => {
    const { hub, open, sent } = setup();
    const { session } = await open();
    const fig = await hub.call(session, "crop_and_annotate_figure", { sourceKind: "pdf", assetId: assetIdOf("Lectures/L3.pdf"), page: 1, cropBox: { x: 0, y: 0, w: 1, h: 1 }, title: "t", annotations: [] });
    const hash = /sha256 ([0-9a-f]{64})/.exec(fig.text)![1];
    expect(await hub.call(session, "emit_page_callout", { sectionId: "s1", conceptId: "C3.1", anchorDataAttr: "C3.1", badgeText: "Here: the inner function\u0000", figureAssetHash: hash })).toMatchObject({ text: "Shown on the student's page." });
    expect(sent[0]).toMatchObject({ t: "page_callout", notebookId: "nb1", sectionId: "s1", conceptId: "C3.1", anchor: "C3.1", badgeText: "Here: the inner function", figure: { jobId: "job1", path: `visual/${hash}.png` } });
    await hub.call(session, "emit_page_callout", { sectionId: "s1", conceptId: "C3.1", anchorDataAttr: "C3.1", badgeText: "x", figureAssetHash: "b".repeat(64) });
    expect(sent[1].figure).toBeUndefined();
    expect(await hub.call(session, "emit_page_callout", { sectionId: "s1", conceptId: "C3.1", anchorDataAttr: '"]<script>', badgeText: "x" })).toMatchObject({ isError: true });
  });

  it("says so when there's no course or no connection", async () => {
    const none = setup({ course: false });
    expect(await none.hub.call((await none.open()).session, "inspect_pdf_page", {})).toMatchObject({ isError: true });
    const offline = setup({ connected: false });
    expect(await offline.hub.call((await offline.open()).session, "emit_page_callout", { sectionId: "s", conceptId: "C", anchorDataAttr: "C", badgeText: "x" })).toMatchObject({ isError: true });
  });

  it("are listed in order and explained only where they work", () => {
    const names = sortedTools().map((t) => t.name);
    expect(names.indexOf("crop_and_annotate_figure")).toBeLessThan(names.indexOf("emit_page_callout"));
    const base = { toolPrefix: "mcp__padsync__", agents: [], maxPerTurn: 2 };
    expect(harnessGuide({ ...base, visual: true })).toMatch(/## Figures[\s\S]*Never write SVG/);
    expect(harnessGuide(base)).not.toMatch(/## Figures/);
  });
});
