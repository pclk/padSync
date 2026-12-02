import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PresenceData, StrokeData } from "@/lib/types";

// Settings → Performance's newer timings: erasing and moving go after their own delay, the iPad's place
// goes live while it scrolls, and every device keeps the lags it measured.

const sync = vi.hoisted(() => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("@/lib/sync", () => sync);
const socket = vi.hoisted(() => ({ sent: [] as Record<string, unknown>[], listener: null as ((f: Record<string, unknown>) => void) | null, now: 0 }));
vi.mock("@/lib/sync-socket", () => ({
  clockKnown: () => true,
  serverNow: () => socket.now,
  sendRoomFrame: (f: Record<string, unknown>) => (socket.sent.push(f), true),
  onRoomFrame: (l: (f: Record<string, unknown>) => void) => ((socket.listener = l), () => (socket.listener = null)),
}));

const { newEntity, putEntities, setDeleted } = await import("@/lib/store");
const { LiveViewSender, watchLiveView } = await import("@/lib/live-view");
const { clearLags, lagStats, recordLag } = await import("@/lib/lags");

beforeEach(() => {
  sync.requestSync.mockClear();
  sync.requestEditSync.mockClear();
  socket.sent = [];
});

describe("which writes wait for the send delay", () => {
  const stroke = () => newEntity<"stroke", StrokeData>("stroke", "nb", "s1", { tool: "pen", color: "#000", size: 2, pts: [0, 0, 0.5, 0, 0, 0], t0: 0, input: "pen", device: "here" });

  it("a new stroke and the iPad's place batch with the send delay", async () => {
    await putEntities([stroke()]);
    await putEntities([{ id: "presence-x", kind: "presence", notebookId: "nb", parentId: "", data: {}, hlc: "", deleted: 0, dirty: 1 }]);
    expect(sync.requestSync).toHaveBeenCalledTimes(2);
    expect(sync.requestEditSync).not.toHaveBeenCalled();
  });

  it("erasing, moving and other edits go after the erase-and-move delay", async () => {
    const [saved] = await putEntities([stroke()]);
    await setDeleted([saved.id], true);
    expect(sync.requestEditSync).toHaveBeenCalledTimes(1);
    await putEntities([newEntity("textbox", "nb", "s1", { x: 0, y: 0, w: 100, text: "hi", fontSize: 20, color: "#000" })]);
    expect(sync.requestEditSync).toHaveBeenCalledTimes(2);
  });
});

describe("live scroll-follow", () => {
  const place = (offsetY: number): PresenceData => ({ device: "ipad1", deviceKind: "ipad", sectionId: "s1", offsetY, at: 0 });

  it("sends at most one frame per interval, the latest place last, stamped on the room's clock", async () => {
    vi.useFakeTimers();
    const sender = new LiveViewSender("nb");
    let y = 0;
    socket.now = 5000;
    sender.update(100, () => place(y));
    y = 50;
    sender.update(100, () => place(y));
    y = 80;
    sender.update(100, () => place(y));
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent[1]).toMatchObject({ t: "view", notebookId: "nb", offsetY: 80, at: 5000 });
    sender.update(0, () => place(1));
    vi.useRealTimers();
  });

  it("the Mac hears the iPad's place in this notebook only, and times the lag", () => {
    clearLags();
    const heard: PresenceData[] = [];
    const off = watchLiveView("nb", (d) => heard.push(d));
    socket.now = 1200;
    socket.listener!({ t: "view", notebookId: "nb", ...place(30), at: 1000 });
    socket.listener!({ t: "view", notebookId: "other", ...place(40), at: 1000 });
    socket.listener!({ t: "view", notebookId: "nb", ...place(50), deviceKind: "desktop", at: 1000 });
    off();
    expect(heard.map((d) => d.offsetY)).toEqual([30]);
    expect(lagStats("follow")).toMatchObject({ n: 1, median: 200 });
  });
});

describe("measured lags", () => {
  it("gives the median and the slowest 5% of the last day, and drops implausible samples", () => {
    clearLags();
    const now = Date.now();
    for (let i = 1; i <= 100; i++) recordLag("ink", i, now);
    recordLag("ink", -5, now);
    recordLag("ink", 120_000, now);
    recordLag("ink", 9999, now - 2 * 86_400_000);
    expect(lagStats("ink", now)).toEqual({ n: 100, median: 51, p95: 96 });
    expect(lagStats("save", now)).toBeNull();
  });
});
