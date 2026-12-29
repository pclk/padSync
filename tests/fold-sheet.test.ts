// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { isRow } from "@/lib/artifact-geometry";
import { lineGeometry, liveSheet, pageFolds, setOpen, wrapFolds } from "@/lib/fold-sheet";

// A page's lines opened in the page's own HTML (src/lib/fold-sheet.ts).

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

let root: HTMLElement;
const page = (html: string) => {
  root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
};
afterEach(() => root.remove());
const names = () => pageFolds(root).map((d) => d.querySelector("summary")!.textContent);
const key = (name: string) => pageFolds(root).find((d) => d.querySelector("summary")!.textContent === name)!.getAttribute("data-fold")!;
const open = (...which: string[]) => { const keys = new Set(which.map(key)); setOpen(root, (k) => keys.has(k)); };

describe("a page's lines", () => {
  it("are full-height rows, unless the page was written on before rows, or it's part of the page", () => {
    const rows = () => [...root.querySelectorAll("summary")].filter(isRow).map((s) => s.textContent);
    const html = `<details><summary>Hint</summary>a</details><details open><summary>Starts open</summary>b</details><details class="your-questions"><summary>Yours</summary>c</details>`;
    page(html);
    expect(rows()).toEqual(["Hint"]);
    // Opened in the page, it's still a row.
    wrapFolds(root);
    open("Hint");
    expect(rows()).toEqual(["Hint"]);
    root.remove();
    page(`<div data-compact="">${html}</div>`);
    expect(rows()).toEqual([]);
  });

  it("open where they are, and close to the page as it was", () => {
    page(`<p>One</p><details><summary>Hint</summary><p>Look</p> at it</details><p>Two</p>`);
    wrapFolds(root);
    const closed = root.innerHTML;
    open("Hint");
    expect(root.querySelector("details")!.open).toBe(true);
    expect(root.querySelector("[data-fold-body]")!.textContent).toBe("Look at it");
    setOpen(root, () => false);
    expect(root.innerHTML).toBe(closed);
  });

  it("open under a row of columns in the page's order, whichever opened first", () => {
    page(`<div style="display:grid" id="row"><details><summary>A</summary><details><summary>In A</summary>a</details></details><details><summary>B</summary>b</details></div><p id="next">Next</p>`);
    wrapFolds(root);
    expect(names()).toEqual(["A", "In A", "B"]);
    open("B");
    open("A", "B");
    const after = [...root.children].map((e) => (e.id ? e.id : e.getAttribute("data-fold-body")));
    expect(after).toEqual(["row", key("A"), key("B"), "next"]);
    // What A holds is after the row now, and still counts as A's.
    expect(names()).toEqual(["A", "In A", "B"]);
    setOpen(root, () => false);
    expect([...root.children].map((e) => e.id)).toEqual(["row", "next"]);
    expect(names()).toEqual(["A", "In A", "B"]);
  });

  it("are laid out open here when no device has made their sheet, and the page stays closed", () => {
    page(`<p>One</p><details><summary>Hint</summary><p>Look</p><details><summary>More</summary>Deeper</details></details>`);
    wrapFolds(root);
    const closed = root.innerHTML, sheet = liveSheet(root);
    expect(root.innerHTML.replaceAll(` style=""`, "")).toBe(closed);
    expect(sheet.geometry.actions.map((a) => (a.data as { fold: { up: number | null } }).fold.up)).toEqual([null, 0]);
    expect([...sheet.page.querySelectorAll("[data-fold-body]")].length).toBe(2);
    expect(sheet.page.textContent).toContain("Deeper");
  });

  it("leave room above for a note that runs on", () => {
    page(`<details><summary>Book pages</summary><p>p. 1</p></details>`);
    wrapFolds(root);
    setOpen(root, () => true, () => 40);
    const room = root.querySelector<HTMLElement>("[data-fold-lead]")!;
    expect(room.style.height).toBe("40px");
    expect(room.nextElementSibling).toBe(root.querySelector("[data-fold-body]"));
    setOpen(root, () => false);
    expect(root.querySelector("[data-fold-lead]")).toBeNull();
  });

  it("don't take one that starts open, nor keep what a refilled slot had opened", () => {
    page(`<details open><summary>Example</summary>Step 1</details><div data-study-questions="C1"><details><summary>1 question</summary>Why?</details></div>`);
    wrapFolds(root);
    expect(root.querySelectorAll("[data-fold]")).toHaveLength(1);
    // No line to press for the open one.
    expect(lineGeometry(root).actions.map((a) => a.data!.text)).toEqual(["Example", "1 question"]);
    open("1 question");
    expect(root.lastElementChild!.hasAttribute("data-fold-moved")).toBe(true);
    root.querySelector("[data-study-questions]")!.innerHTML = "<details><summary>2 questions</summary>Why? How?</details>";
    wrapFolds(root);
    expect(root.querySelector("[data-fold-moved]")).toBeNull();
    expect(root.querySelectorAll("[data-fold]")).toHaveLength(1);
  });
});
