import type { CitationAnchor } from "../src/lib/citation-types.ts";

export interface NotebookHit {
  notebook: string;
  notebookId: string;
  title: string | null;
  page: string;
  excerpt: string;
}

// The model cites a short key. Only the bridge fills in the source text and destination.
export class StudyCitations {
  private anchors = new Map<string, CitationAnchor>();

  register(label: string, quote: string, section?: NotebookHit) {
    const key = "src" + (this.anchors.size + 1);
    const common = { label: label.slice(0, 200), quote: quote.trim().slice(0, 1200) };
    this.anchors.set(key, section?.notebookId && section.page
      ? { ...common, kind: "section", notebookId: section.notebookId, sectionId: section.page }
      : { ...common, kind: "excerpt" });
    return `[cite:${key}]`;
  }

  finish(answer: string) {
    if (!this.anchors.size) return answer;
    const block = /\n?```padsync-citations[^\n]*\n([\s\S]*?)(?:\n```[ \t]*(?:\n|$)|$)/;
    const existing = block.exec(answer);
    const refs = new Map<string, unknown>();
    if (existing) {
      try {
        const data = JSON.parse(existing[1]);
        if (Array.isArray(data)) data.forEach((v, i) => refs.set(v?.id ?? "c" + (i + 1), v));
        else for (const [key, value] of Object.entries(data)) refs.set(key, value);
      } catch { /* still attach the known sources */ }
    }
    const used = new Map<string, unknown>();
    const text = answer.replace(block, "\n").replace(/\[cite:([A-Za-z0-9_-]{1,32})\]/g, (token, id) => {
      const anchor = this.anchors.get(id) ?? refs.get(id);
      if (!anchor || (used.size >= 50 && !used.has(id))) return "";
      used.set(id, anchor);
      return token;
    }).trimEnd();
    if (!used.size) return text;
    // A code fence in a source must not end the metadata block.
    const json = JSON.stringify(Object.fromEntries(used)).replaceAll("`", "\\u0060");
    return text + "\n\n```padsync-citations\n" + json + "\n```";
  }
}
