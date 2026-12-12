// @vitest-environment jsdom
import { expect, it } from "vitest";
import { sanitizeHtml } from "@/lib/html-page";
import { renderMarkdownDocument } from "@/lib/markdown";
import { formatSourceDocument } from "@/lib/source-document";

it("folds a saved site's navigation while keeping the article and its table readable", () => {
  const root = document.createElement("article");
  root.innerHTML = sanitizeHtml(renderMarkdownDocument([
    "|             | Semester 1                     |",
    "|             |                                |",
    "| Info...     | Weightages:                    |",
    "|             |                                |",
    "|  Staff      |   ------------------  ----     |",
    "|  CA         |     Tutorials           5%     |",
    "|             |                                |",
    "| More...     |     Final exam          50%    |",
    "|             |   ------------------  ----     |",
    "+-------------+--------------------------------+",
    "|             | Updated yesterday.             |",
    "+-------------+--------------------------------+",
  ].join("\n")).html);
  formatSourceDocument(root);
  formatSourceDocument(root);
  expect(root.querySelector("details")?.textContent).toContain("Staff");
  expect(root.querySelector(".md-article table")?.textContent).toContain("Final exam");
  expect(root.querySelector(".md-label")?.textContent).toBe("Weightages:");
  expect(root.querySelector(".md-article")?.textContent).toContain("Updated yesterday.");
  expect(root.querySelectorAll("table")).toHaveLength(1);
});

it("preserves ordinary single-row grids", () => {
  const root = document.createElement("article");
  root.innerHTML = renderMarkdownDocument("| Room | Tutor |\n+------+-------+").html;
  formatSourceDocument(root);
  expect(root.querySelectorAll("td")).toHaveLength(2);
});
