import { describe, expect, it } from "vitest";
import { initialNarrowPane, visiblePanes } from "@/components/sources/layout";

describe("Sources narrow-screen pane selection", () => {
  it("starts with Files when a course has no file picked, and Preview when one is picked", () => {
    expect(initialNarrowPane({ hasCourse: true, hasFile: false, panelParam: null })).toBe("files");
    expect(initialNarrowPane({ hasCourse: true, hasFile: true, panelParam: null })).toBe("preview");
  });

  it("opens the right panel when ?panel=pages is requested on a course", () => {
    expect(initialNarrowPane({ hasCourse: true, hasFile: false, panelParam: "pages" })).toBe("panel");
    expect(initialNarrowPane({ hasCourse: true, hasFile: true, panelParam: "pages" })).toBe("panel");
  });

  it("opens the setup card (preview) when the folder is not a course yet", () => {
    expect(initialNarrowPane({ hasCourse: false, hasFile: false, panelParam: null })).toBe("preview");
    expect(initialNarrowPane({ hasCourse: false, hasFile: false, panelParam: "pages" })).toBe("preview");
  });

  it("shows only the active narrow pane below the wide breakpoint even when both wide flags are true", () => {
    expect(visiblePanes({ wide: false, hasCourse: true, leftOpen: true, rightOpen: true, narrowPane: "files" })).toEqual({
      showLeft: true,
      showRight: false,
    });
    expect(visiblePanes({ wide: false, hasCourse: true, leftOpen: true, rightOpen: true, narrowPane: "panel" })).toEqual({
      showLeft: false,
      showRight: true,
    });
    expect(visiblePanes({ wide: false, hasCourse: true, leftOpen: true, rightOpen: true, narrowPane: "preview" })).toEqual({
      showLeft: false,
      showRight: false,
    });
  });

  it("keeps independent left and right panes on wide screens", () => {
    expect(visiblePanes({ wide: true, hasCourse: true, leftOpen: true, rightOpen: true, narrowPane: "preview" })).toEqual({
      showLeft: true,
      showRight: true,
    });
    expect(visiblePanes({ wide: true, hasCourse: true, leftOpen: false, rightOpen: true, narrowPane: "files" })).toEqual({
      showLeft: false,
      showRight: true,
    });
    expect(visiblePanes({ wide: true, hasCourse: false, leftOpen: true, rightOpen: true, narrowPane: "panel" })).toEqual({
      showLeft: true,
      showRight: false,
    });
  });
});
