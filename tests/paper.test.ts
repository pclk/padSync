// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import {
  DEFAULT_PAPER, PAGE_SIZES, PAPER_PATTERNS, PAPER_PRESETS, TEMPLATE_IDS, blankPage, paperFields, paperOf, paperStyle, readPaper, tileSvg,
} from "@/lib/paper";
import { TEMPLATES } from "@/lib/schema";
import { createNotebook, insertSectionAfter, liveSections, setPaper } from "@/lib/store";
import type { NotebookEntity, SectionEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Notebook paper (src/lib/paper.ts): patterns, colours, line weights and page sizes, chosen when a
// notebook is made, kept as what its new pages get, and changeable on a page or all of them.

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
});

describe("paper spec", () => {
  it("knows every template the schema accepts, and the iPad app draws each one", () => {
    expect([...TEMPLATE_IDS].sort()).toEqual([...TEMPLATES].sort());
    const swift = readFileSync("ios/PadSync/Notebook/Paper.swift", "utf8");
    for (const t of TEMPLATE_IDS) expect(swift, t).toContain(`"${t}"`);
    for (const z of Object.keys(PAGE_SIZES)) if (z !== "screen") expect(swift, z).toContain(`"${z}"`);
  });

  it("keeps the original four papers' geometry and colours", () => {
    expect(PAPER_PATTERNS.dots.tile).toMatchObject({ w: 28, h: 28, x: 14, y: 14 });
    expect(PAPER_PATTERNS.lines.tile).toMatchObject({ h: 36, y: 24 });
    expect(tileSvg(PAPER_PATTERNS.dots.tile!, "normal")).toContain("#cbd5e1");
    expect(tileSvg(PAPER_PATTERNS.grid.tile!, "normal")).toContain("#e2e8f0");
    expect(tileSvg(PAPER_PATTERNS.lines.tile!, "normal")).toContain("#dbe3ee");
    expect(paperStyle("plain")).toMatchObject({ backgroundColor: "#ffffff", backgroundImage: "none" });
  });

  it("draws decor and tiles as layered backgrounds", () => {
    const s = paperStyle("cornell", "ivory", "bold");
    expect(s.backgroundColor).toBe("#fbf7ec");
    expect(String(s.backgroundImage).split("url(").length - 1).toBe(1);
    expect(String(s.backgroundPosition)).toContain("calc(100% - 240px)");
    expect(String(paperStyle("columns").backgroundPosition)).toContain("50% 0");
  });

  it("reads unknown or missing choices as the default", () => {
    expect(readPaper(undefined)).toEqual(DEFAULT_PAPER);
    expect(readPaper({ template: "nope", color: "plaid", weight: 3, size: "a0" })).toEqual(DEFAULT_PAPER);
    expect(paperStyle("from-a-newer-app", "plaid", "x").backgroundImage).toBe("none");
  });

  it("leaves white paper and normal lines out of a page, as before", () => {
    expect(paperFields(DEFAULT_PAPER)).toEqual({ template: "dots", minHeight: 1032 });
    expect(blankPage()).toEqual({ blocks: [], template: "dots", minHeight: 1032 });
    expect(paperFields({ template: "legal", color: "yellow", weight: "faint", size: "a4-portrait" })).toEqual({ template: "legal", minHeight: 1946, paperColor: "yellow", lineWeight: "faint" });
  });

  it("finds a page's size from its height", () => {
    for (const p of PAPER_PRESETS) expect(paperOf({ ...paperFields(p.paper) })).toEqual(p.paper);
  });
});

describe("notebooks on paper", () => {
  it("makes a notebook's pages, and its later pages, on the chosen paper", async () => {
    const paper = { template: "graph", color: "green", weight: "normal", size: "letter-portrait" } as const;
    const id = await createNotebook("Lab", [blankPage({ paper }), blankPage({ paper }), blankPage({ paper })], undefined, undefined, undefined, undefined, undefined, paper);
    const nb = (await db.entities.get(id)) as NotebookEntity;
    expect(nb.data.paper).toEqual(paper);
    let secs = (await liveSections(id)) as SectionEntity[];
    expect(secs).toHaveLength(3);
    expect(secs.every((s) => s.data.template === "graph" && s.data.paperColor === "green" && s.data.minHeight === PAGE_SIZES["letter-portrait"].height)).toBe(true);

    await insertSectionAfter(id, secs[0], secs);
    secs = (await liveSections(id)) as SectionEntity[];
    expect(secs).toHaveLength(4);
    expect(secs[1].data).toMatchObject({ template: "graph", paperColor: "green" });
  });

  it("keeps notebooks without paper on dotted pages", async () => {
    const id = await createNotebook("Old");
    const secs = (await liveSections(id)) as SectionEntity[];
    await insertSectionAfter(id, secs[0], secs);
    const after = (await liveSections(id)) as SectionEntity[];
    expect(after.map((s) => s.data.template)).toEqual(["dots", "dots"]);
    expect(after[1].data.paperColor).toBeUndefined();
  });

  it("changes a page's paper, or all of them, and what new pages get", async () => {
    const id = await createNotebook("N", [blankPage(), blankPage()]);
    const secs = (await liveSections(id)) as SectionEntity[];
    await setPaper(id, [secs[0].id], { template: "lines-wide", color: "ivory", weight: "bold", size: "square" }, { resize: false, asDefault: false });
    let now = (await liveSections(id)) as SectionEntity[];
    expect(now[0].data).toMatchObject({ template: "lines-wide", paperColor: "ivory", lineWeight: "bold", minHeight: 1032 });
    expect(now[1].data.template).toBe("dots");

    await setPaper(id, secs.map((s) => s.id), { template: "plain", color: "white", weight: "normal", size: "square" }, { resize: true, asDefault: true });
    now = (await liveSections(id)) as SectionEntity[];
    for (const s of now) {
      expect(s.data).toMatchObject({ template: "plain", minHeight: 1376 });
      expect(s.data.paperColor).toBeUndefined();
      expect(s.data.lineWeight).toBeUndefined();
    }
    expect(((await db.entities.get(id)) as NotebookEntity).data.paper).toMatchObject({ template: "plain", size: "square" });
  });
});
