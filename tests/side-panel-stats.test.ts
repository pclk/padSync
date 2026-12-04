// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// PS-084: a section's statistics (which reread its whole stroke history) are only queried while
// they can be seen.

const spy = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/export", async (orig) => {
  const real = await orig<typeof import("@/lib/export")>();
  return { ...real, sectionStats: async (id: string) => { spy.calls++; return real.sectionStats(id); } };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { spy.calls = 0; });

describe("when the statistics are on screen", () => {
  it("only with the panel shown, on Section or Contents, and on the Mac with the actions open", async () => {
    const { sectionStatsVisible } = await import("@/components/SidePanel");
    expect(sectionStatsVisible({ shown: false, tab: "section", actionsOpen: true })).toBe(false);
    expect(sectionStatsVisible({ shown: true, tab: "chat", actionsOpen: true })).toBe(false);
    expect(sectionStatsVisible({ shown: true, tab: "contents", desktop: true, actionsOpen: false })).toBe(false);
    expect(sectionStatsVisible({ shown: true, tab: "contents", desktop: true, actionsOpen: true })).toBe(true);
    expect(sectionStatsVisible({ shown: true, tab: "section", desktop: false, actionsOpen: false })).toBe(true);
  });

  it("queries while mounted, counts erased strokes, and stops once unmounted", async () => {
    const { SectionStatsView } = await import("@/components/SidePanel");
    const { db } = await import("@/lib/db");
    await db.entities.clear();
    const stroke = (id: string, deleted: 0 | 1, t0: number) =>
      ({ id, kind: "stroke", notebookId: "nb", parentId: "sec", data: { tool: "pen", color: "#000", size: 2, t0, pts: [1, 1, 0.5, 1, 0, 0, 2, 2, 0.5, 1, 0, 500] }, hlc: `${t0}`, deleted, dirty: 0 }) as never;
    await db.entities.bulkPut([stroke("a", 0, 1000), stroke("b", 1, 2000)]);
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(SectionStatsView, { sectionId: "sec", sectionHlc: "1" })));
    await vi.waitFor(() => expect(host.querySelector("[data-section-stats]")).not.toBeNull());
    const text = host.textContent ?? "";
    expect(text).toMatch(/Strokes\s*1/);
    expect(text).toMatch(/Erased\s*1/);
    expect(spy.calls).toBeGreaterThan(0);

    await act(async () => root.unmount());
    const before = spy.calls;
    await db.entities.put(stroke("c", 0, 3000));
    await new Promise((r) => setTimeout(r, 50));
    expect(spy.calls).toBe(before);
  });

  it("isn't queried by the panel itself any more", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(process.cwd(), "src/components/SidePanel.tsx"), "utf8");
    const panel = source.slice(source.indexOf("export function SidePanel"));
    expect(panel).not.toMatch(/sectionStats\(/);
  });
});
