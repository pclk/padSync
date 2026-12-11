// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { mb, ProgressBar, timeLeft } from "@/components/ProgressBar";

// The one progress bar for long work (docs/performance-plan.md §2.3): determinate or not, with Cancel.

describe("ProgressBar", () => {
  it("shows how far, says what, and cancels", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const onCancel = vi.fn();
    await act(async () => root.render(createElement(ProgressBar, { value: 0.42, label: "PDF import progress", detail: "Reading page 14 of 33", onCancel })));
    expect(host.querySelector("[data-progress]")?.getAttribute("data-progress")).toBe("42");
    expect(host.querySelector("progress")?.getAttribute("aria-label")).toBe("PDF import progress");
    expect(host.textContent).toContain("Reading page 14 of 33");
    host.querySelector("button")!.click();
    expect(onCancel).toHaveBeenCalledOnce();
    await act(async () => root.render(createElement(ProgressBar, { value: null, label: "x" })));
    expect(host.querySelector("[data-progress]")?.getAttribute("data-progress")).toBe("indeterminate");
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.unmount());
  });

  it("formats sizes and time left", () => {
    expect(mb(13_002_342, 29_360_128)).toBe("12.4 / 28.0 MB");
    expect(timeLeft(30_000)).toBe("under a minute left");
    expect(timeLeft(360_000)).toBe("about 6 min left");
    expect(timeLeft(null)).toBe("");
  });
});
