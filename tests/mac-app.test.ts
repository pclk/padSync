import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardsNotice, cardsWaiting, finishedReplies, inMacApp, keepAwake, notifyMac, resetMacAppState, safePath, setMacBadge, windowFocused } from "@/lib/mac-app";
import { inNativeApp, nativeCovered, pageAwake, pageShown } from "@/lib/native";

// A page in a browser, in the Mac app (its own `padsyncMac` handler) or in the iPad app (`padsync`).
let posted: unknown[] = [];
function page(opts: { mac?: boolean; ios?: boolean; awake?: boolean; focused?: boolean; visible?: boolean; covered?: boolean; hasFocus?: boolean } = {}) {
  posted = [];
  const handlers: Record<string, { postMessage(m: unknown): void }> = {};
  if (opts.mac) handlers.padsyncMac = { postMessage: (m) => posted.push(m) };
  if (opts.ios) handlers.padsync = { postMessage: (m) => posted.push(m) };
  vi.stubGlobal("window", {
    webkit: { messageHandlers: handlers },
    ...(opts.mac ? { padsyncMac: { version: 1, awake: opts.awake ?? true } } : {}),
    ...(opts.focused !== undefined ? { padsyncMacFocused: opts.focused } : {}),
    ...(opts.covered ? { padsyncCovered: true } : {}),
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("document", { visibilityState: opts.visible === false ? "hidden" : "visible", hasFocus: () => opts.hasFocus ?? true });
}

beforeEach(() => resetMacAppState());
afterEach(() => vi.unstubAllGlobals());

describe("telling the Mac app apart", () => {
  it("is off in a browser, and every call does nothing", () => {
    page({ visible: false, hasFocus: false });
    expect(inMacApp()).toBe(false);
    expect(keepAwake()).toBe(false);
    expect(notifyMac({ kind: "notice", id: "a", title: "t", body: "b" })).toBe(false);
    setMacBadge(3);
    expect(posted).toEqual([]);
  });

  it("is on in the Mac app, which is never taken for the iPad app", () => {
    page({ mac: true });
    expect(inMacApp()).toBe(true);
    expect(inNativeApp()).toBe(false);
  });

  it("is off in the iPad app", () => {
    page({ ios: true });
    expect(inMacApp()).toBe(false);
    expect(inNativeApp()).toBe(true);
  });
});

describe("keeping the page awake", () => {
  it("a shown page is awake anywhere", () => {
    page();
    expect(pageShown()).toBe(true);
    expect(pageAwake()).toBe(true);
  });

  it("a hidden browser tab sleeps, as before", () => {
    page({ visible: false });
    expect(pageAwake()).toBe(false);
  });

  it("the iPad app's covered web screens sleep, as before", () => {
    page({ ios: true, covered: true });
    expect(nativeCovered()).toBe(true);
    expect(pageAwake()).toBe(false);
  });

  it("the Mac app's parked window stays awake but isn't shown", () => {
    page({ mac: true, visible: false, covered: true });
    expect(pageShown()).toBe(false);
    expect(pageAwake()).toBe(true);
  });

  it("only while the app asks for it", () => {
    page({ mac: true, awake: false, visible: false });
    expect(pageAwake()).toBe(false);
  });
});

describe("notifications", () => {
  it("are sent only when nobody is looking at the window", () => {
    page({ mac: true, focused: true });
    expect(windowFocused()).toBe(true);
    expect(notifyMac({ kind: "notice", id: "a", title: "t", body: "b" })).toBe(false);
    page({ mac: true, focused: false });
    expect(notifyMac({ kind: "notice", id: "a", title: "Finished", body: "CS2030S:  pages\n rendered", path: "/sources?course=c1" })).toBe(true);
    expect(posted).toEqual([{ type: "notify", kind: "notice", id: "a", title: "Finished", body: "CS2030S: pages rendered", path: "/sources?course=c1" }]);
  });

  it("shorten long text", () => {
    page({ mac: true, focused: false });
    notifyMac({ kind: "reply", id: "r", title: "x".repeat(200), body: "y".repeat(500) });
    const sent = posted[0] as { title: string; body: string };
    expect(sent.title).toHaveLength(120);
    expect(sent.body).toHaveLength(240);
    expect(sent.body.endsWith("…")).toBe(true);
  });

  it("only link within the site", () => {
    expect(safePath("/cards?tab=approve")).toBe("/cards?tab=approve");
    expect(safePath("//evil.example/x")).toBeUndefined();
    expect(safePath("https://evil.example")).toBeUndefined();
    page({ mac: true, focused: false });
    notifyMac({ kind: "notice", id: "a", title: "t", body: "b", path: "//evil.example" });
    expect(posted[0]).not.toHaveProperty("path");
  });
});

describe("finished replies", () => {
  const turn = (jobId: string, status: string, output = "", error: string | null = null) => ({ jobId, status, question: "Why?", output, error });

  it("announce a reply that finishes, once", () => {
    const seen = new Map<string, string>();
    expect(finishedReplies(seen, [turn("j1", "queued")], "Lecture 4")).toEqual([]);
    expect(finishedReplies(seen, [turn("j1", "running", "Because")], "Lecture 4")).toEqual([]);
    expect(finishedReplies(seen, [turn("j1", "done", "Because it converges.")], "Lecture 4")).toEqual([{ kind: "reply", id: "reply-j1", title: "Lecture 4", body: "Because it converges." }]);
    expect(finishedReplies(seen, [turn("j1", "done", "Because it converges.")], "Lecture 4")).toEqual([]);
  });

  it("never announce replies that were already finished when the chat opened", () => {
    expect(finishedReplies(new Map(), [turn("j1", "done", "old"), turn("j2", "error")], "t")).toEqual([]);
  });

  it("announce failures, but not a reply someone stopped", () => {
    const seen = new Map([["j1", "running"], ["j2", "running"]]);
    const out = finishedReplies(seen, [turn("j1", "error", "", "timed out"), turn("j2", "cancelled")], "");
    expect(out).toEqual([{ kind: "reply", id: "reply-j1", title: "Reply failed", body: "Failed: timed out (asked: Why?)" }]);
  });
});

describe("cards waiting", () => {
  it("counts only cards waiting for a decision", () => {
    expect(cardsWaiting([{ data: { status: "pending" } }, { data: {} }, { data: { status: "approved" } }, { data: { status: "pending" } }])).toBe(2);
  });

  it("is a notification only when new cards arrive", () => {
    expect(cardsNotice(null, 5)).toBeNull();
    expect(cardsNotice(5, 5)).toBeNull();
    expect(cardsNotice(5, 3)).toBeNull();
    expect(cardsNotice(3, 4)).toMatchObject({ kind: "cards", body: "1 new card waiting for approval (4 in all).", path: "/cards?tab=approve" });
  });

  it("sends the badge only when it changes", () => {
    page({ mac: true });
    setMacBadge(2);
    setMacBadge(2);
    setMacBadge(0);
    expect(posted).toEqual([{ type: "badge", count: 2 }, { type: "badge", count: 0 }]);
  });
});
