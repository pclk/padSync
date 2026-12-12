import { sanitizeHtml } from "../../src/lib/html-page";
import { headingId, renderMarkdownDocument } from "../../src/lib/markdown";
import { formatSourceDocument } from "../../src/lib/source-document";
import "../../src/lib/source-document.css";

const appearance = matchMedia("(prefers-color-scheme: dark)");
function theme() {
  document.documentElement.dataset.theme = appearance.matches ? "dark" : "light";
}
theme();
appearance.addEventListener("change", theme);

const article = document.querySelector("article")!;
article.addEventListener("click", (event) => {
  const link = (event.target as Element).closest("a");
  const href = link?.getAttribute("href");
  if (!href?.startsWith("#")) return;
  event.preventDefault();
  if (href === "#") return;
  const id = decodeURIComponent(href.slice(1));
  (document.getElementById(id) ?? document.getElementById(headingId(id)))?.scrollIntoView();
});

function renderSource(text: string) {
  const doc = renderMarkdownDocument(text);
  const meta = document.querySelector("dl")!;
  meta.replaceChildren();
  for (const [key, value] of doc.meta) {
    const label = document.createElement("dt");
    const detail = document.createElement("dd");
    label.textContent = key;
    detail.textContent = value;
    meta.append(label, detail);
  }
  article.innerHTML = sanitizeHtml(doc.html) || "This file is empty.";
  formatSourceDocument(article);
  window.scrollTo(0, 0);
}
Object.assign(window, { renderSource });
