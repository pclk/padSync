// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PageHistory } from "@/components/PageHistory";
import { db } from "@/lib/db";
import { newEntity, putEntities } from "@/lib/store";
import type { SectionData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("@/components/page-lines", () => ({ showLine: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("requires a new choice when Page history offers the version just replaced by Restore", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  // Keep the two revisions far enough apart that history records both.
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now - 20_000);
  const [original] = await putEntities([newEntity<"section", SectionData>("section", "nb", "", {
    title: "Relations", order: 0, blocks: [], template: "dots", createdAt: Date.now(), minHeight: 500,
  }, "relations")]);
  vi.setSystemTime(now - 10_000);
  const [section] = await putEntities([{ ...original, data: { ...original.data, order: 2 } }]);
  vi.useRealTimers();

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const choice = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const restore = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const moment = () => host.querySelector<HTMLInputElement>('input[type="range"]')?.value;
  try {
    await act(async () => root.render(createElement(PageHistory, { notebookId: "nb", section, onClose: vi.fn() })));
    await vi.waitFor(() => expect(moment()).toBe("0"));
    act(() => choice().click());
    expect(restore().disabled).toBe(false);
    act(() => restore().click());
    await vi.waitFor(() => expect(moment()).toBe("1"));
    expect((await db.entities.get(section.id))?.data).toEqual(original.data);
    expect(choice().checked).toBe(false);
    expect(restore().disabled).toBe(true);
    act(() => choice().click());
    expect(restore().disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
