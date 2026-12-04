import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StrokeEntity } from "@/lib/types";
import { focusOnEnter } from "@/components/chat/Composer";

// PS-024: a stroke the store refuses stays on screen, is reported, and a retry saves it once,
// under its own id, with its undo step. PS-002: finishing a stroke over the chat panel doesn't
// put the cursor in the message box (where the eraser shortcut would then be typed).

const rows = vi.hoisted(() => new Map<string, StrokeEntity>());
const store = vi.hoisted(() => ({
  failNext: 0,
  putEntities: vi.fn(async (list: StrokeEntity[]) => {
    if (store.failNext > 0) { store.failNext--; throw new DOMException("full", "QuotaExceededError"); }
    for (const r of list) rows.set(r.id, { ...r, hlc: "h" });
    return list.map((r) => ({ ...r, hlc: "h" }));
  }),
  newEntity: (kind: string, notebookId: string, parentId: string, data: unknown, id: string) => ({ id, kind, notebookId, parentId, data, hlc: "", deleted: 0, dirty: 1 }),
  logEvent: vi.fn(async () => {}),
  setDeleted: vi.fn(async (ids: string[], deleted: boolean) => { for (const id of ids) { const r = rows.get(id); if (r) rows.set(id, { ...r, deleted: deleted ? 1 : 0 }); } }),
  moveStrokes: vi.fn(async () => {}),
}));
vi.mock("@/ink/render", () => ({ strokePath: vi.fn(() => ({})), seedPath: vi.fn(), paintStroke: vi.fn(), cachedPath: vi.fn() }));
vi.mock("@/lib/store", () => store);
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "dev" }));

const el = { getBoundingClientRect: () => ({ left: 0, top: 0 }), setPointerCapture() {} } as unknown as HTMLElement;
const sec = { id: "sec", el, strokes: () => [] };
const ev = (type: string, x: number) =>
  ({ type, pointerType: "pen", button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, clientX: x, clientY: x, pressure: 0.5, timeStamp: x, preventDefault() {} }) as unknown as PointerEvent;

beforeEach(() => {
  rows.clear();
  store.failNext = 0;
  store.putEntities.mockClear();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("window", { devicePixelRatio: 2, innerWidth: 100, innerHeight: 100 });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("keeps a refused stroke, reports it, and saves it once under its own id on retry", async () => {
  vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout"] });
  const { InkController } = await import("@/ink/controller");
  const errors: number[] = [];
  const c = new InkController("nb", { kind: "pen", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 },
    { onSelection() {}, onDragging() {}, onTextCreate() {}, onSaveError: (n) => errors.push(n) });
  store.failNext = 1;
  c.down(ev("pointerdown", 10), sec);
  for (const x of [20, 30, 40]) c.move(ev("pointermove", x), sec);
  c.up(ev("pointerup", 40));
  await vi.waitFor(() => expect(errors).toEqual([1]));
  const id = (store.putEntities.mock.calls[0][0] as StrokeEntity[])[0].id;
  vi.advanceTimersByTime(2500);
  expect(c.unsavedStrokes).toBe(1); // still there after the 1.5 s a saved stroke's overlay lasts
  expect(rows.size).toBe(0);

  expect(await c.retryFailedWrites()).toBe(true);
  expect([...rows.keys()]).toEqual([id]);
  expect(errors).toEqual([1, 0]);
  expect(c.unsavedStrokes).toBe(0);
  // Its undo step came with the save: undo erases it, redo brings it back.
  await c.undo.undo();
  expect(rows.get(id)?.deleted).toBe(1);
  await c.undo.redo();
  expect(rows.get(id)?.deleted).toBe(0);
});

it("retries refused strokes when a later stroke saves, keeping both", async () => {
  const { InkController } = await import("@/ink/controller");
  const errors: number[] = [];
  const c = new InkController("nb", { kind: "pen", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 },
    { onSelection() {}, onDragging() {}, onTextCreate() {}, onSaveError: (n) => errors.push(n) });
  store.failNext = 2;
  for (const start of [10, 50]) {
    c.down(ev("pointerdown", start), sec);
    for (const d of [5, 10, 15]) c.move(ev("pointermove", start + d), sec);
    c.up(ev("pointerup", start + 15));
    await vi.waitFor(() => expect(errors.length).toBeGreaterThanOrEqual(start === 10 ? 1 : 2));
  }
  expect(c.unsavedStrokes).toBe(2);
  c.down(ev("pointerdown", 80), sec);
  for (const d of [5, 10, 15]) c.move(ev("pointermove", 80 + d), sec);
  c.up(ev("pointerup", 95));
  await vi.waitFor(() => expect(rows.size).toBe(3));
  expect(errors.at(-1)).toBe(0);
});

it("doesn't focus the chat for a stroke released over it, only for the mouse moving in (PS-002)", () => {
  const base = { pointerType: "mouse", buttons: 0, sinceRelease: 10_000, typingElsewhere: false, textSelected: false };
  expect(focusOnEnter(base)).toBe(true);
  expect(focusOnEnter({ ...base, sinceRelease: 5 })).toBe(false); // the release of a drag from the page
  expect(focusOnEnter({ ...base, buttons: 1 })).toBe(false);
  expect(focusOnEnter({ ...base, pointerType: "pen" })).toBe(false);
  expect(focusOnEnter({ ...base, typingElsewhere: true })).toBe(false);
});
