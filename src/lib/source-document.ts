/** Saved sites sometimes put the whole article beside a navigation menu in
 * a Pandoc grid. Unwrap that layout after sanitising, keeping data tables intact. */
export function formatSourceDocument(root: HTMLElement) {
  for (const table of root.querySelectorAll<HTMLTableElement>(":scope > table.md-grid")) {
    const rows = [...table.rows];
    if (!rows.length || table.tHead || rows.some((row) => row.cells.length !== 2)) continue;
    // Some exports put the footer in a separate row with an empty menu cell.
    if (rows.slice(1).some((row) => row.cells[0].hasChildNodes())) continue;
    const menu = rows[0].cells[0];
    const groups = [...menu.querySelectorAll(":scope > p")].filter((p) => /(?:\.\.\.|…)$/.test(p.textContent.trim()));
    if (groups.length < 2 || !menu.querySelector("br")) continue;

    const details = document.createElement("details");
    details.className = "md-menu";
    const title = document.createElement("summary");
    title.textContent = "Site menu";
    details.append(title, ...menu.childNodes);
    const article = document.createElement("section");
    article.className = "md-article";
    for (const row of rows) article.append(...row.cells[1].childNodes);
    table.replaceWith(details, article);

    // The saved page has plain labels above each paragraph or table, with no heading markup.
    for (const p of article.querySelectorAll(":scope > p:not(:first-child)")) {
      const label = p.textContent.trim();
      if (!p.childElementCount && label.length <= 60 && /[\p{L}:]$/u.test(label) &&
          p.nextElementSibling?.matches("p, table, ul, ol")) p.classList.add("md-label");
    }
  }
}
