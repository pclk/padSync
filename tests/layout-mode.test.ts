import { describe, expect, it } from "vitest";
import { notebookTabs, selectedNotebookTab, isLayoutMode, panelWidth, shouldFollowNotebook } from "@/lib/layout-mode";
describe("layout-mode", () => {
  it("panelWidth hides the panel for drawing, splits 50/50 for half and 25/75 for chat", () => {
    expect(panelWidth("drawing", 1440)).toBe(0);
    expect(panelWidth("drawing", 500, 200)).toBe(0);
    expect(panelWidth("half", 1440)).toBe(720);
    // Chat gives way just enough to keep a whole 25% page beside it.
    expect(panelWidth("chat", 1440)).toBe(1064);
    expect(panelWidth("chat", 2560)).toBe(1920);
    expect(panelWidth("half", 901)).toBe(451);
    // A window this narrow keeps a whole 25% page beside chat (see notebook-viewport tests).
    expect(panelWidth("chat", 800)).toBe(424);
  });
  it("rejects modes this version doesn't know, such as the old auto", () => {
    expect(isLayoutMode("auto")).toBe(false);
    expect(["drawing", "half", "chat"].every(isLayoutMode)).toBe(true);
  });
});

describe("following between notebooks", () => {
  const state = { following: true, currentId: "a", targetId: "b", openedAt: 90, reportedAt: 100, now: 101, idle: true, composing: false };
  it("follows fresh presence in another notebook", () => expect(shouldFollowNotebook(state)).toBe(true));
  it.each([{ openedAt: 101 }, { composing: true }, { idle: false }, { following: false }, { targetId: "a" }, { now: 60101 }, { now: 0 }])(
    "stays put with %o", (change) => expect(shouldFollowNotebook({ ...state, ...change })).toBe(false),
  );
});

describe("companion tabs", () => {
  const context = { desktop: true, book: false, pack: false, lecture: false, study: false };
  it("offers Chat and Contents for every desktop notebook", () => {
    expect(notebookTabs(context)).toEqual(["chat", "contents"]);
    expect(notebookTabs({ ...context, book: true, lecture: true })).toEqual(["chat", "contents"]);
  });
  it("adds tabs for the current material", () => {
    expect(notebookTabs({ ...context, pack: true, lecture: true })).toEqual(["chat", "material", "lecture", "contents"]);
    expect(notebookTabs({ ...context, study: true })).toEqual(["chat", "study", "contents"]);
    // A pack keeps the player in reach on pages without lecture links.
    expect(notebookTabs({ ...context, pack: true })).toEqual(["chat", "material", "lecture", "contents"]);
  });
  it("shows Chat when a tab becomes unavailable", () => {
    expect(selectedNotebookTab("lecture", notebookTabs(context))).toBe("chat");
    expect(selectedNotebookTab("contents", notebookTabs(context))).toBe("contents");
  });
  it("keeps the iPad tabs", () => expect(notebookTabs({ ...context, desktop: false })).toEqual(["chat", "study", "section", "material", "lecture"]));
});
