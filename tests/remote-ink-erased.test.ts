import { beforeEach, expect, it, vi } from "vitest";
import type { StrokeData } from "@/lib/types";

// Another device's live copy (InkController.showRemote) waits for the saved stroke to paint. If that
// stroke is erased before it ever paints here, the copy must go at once (dropRemote), not float on
// top of the page until the 30 s wait runs out.

vi.mock("@/ink/render", () => ({ strokePath: vi.fn(() => ({})), seedPath: vi.fn(), paintStroke: vi.fn(), cachedPath: vi.fn() }));
vi.mock("@/lib/store", () => ({ putEntities: vi.fn(async () => []), newEntity: vi.fn(), logEvent: vi.fn(async () => {}), setDeleted: vi.fn(async () => {}), moveStrokes: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "dev" }));

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

const data: StrokeData = { tool: "pen", color: "#000", size: 2, pts: [1, 1, 0.5, 1.57, 0, 0], t0: 1, input: "pen", device: "ipad" };
const make = async () => {
  const { InkController } = await import("@/ink/controller");
  return new InkController("nb", { kind: "pen", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 }, { onSelection() {}, onDragging() {}, onTextCreate() {} });
};

it("drops a copy waiting for a stroke that arrives erased", async () => {
  const c = await make();
  c.showRemote("live", "s1", data);
  c.hideRemote("live", "saved");
  expect(c.remoteIds()).toEqual(["saved"]);
  c.dropRemote(["saved"]);
  expect(c.remoteIds()).toEqual([]);
});

it("doesn't keep or redraw a copy whose stroke was erased before the hand-over", async () => {
  const c = await make();
  c.showRemote("live", "s1", data);
  c.dropRemote(["saved"]);
  c.hideRemote("live", "saved");
  expect(c.remoteIds()).toEqual([]);
  // A copy still playing (live-ink.ts runs a little behind) under the erased id isn't drawn again.
  c.dropRemote(["same"]);
  c.showRemote("same", "s1", data);
  expect(c.remoteIds()).toEqual([]);
});
