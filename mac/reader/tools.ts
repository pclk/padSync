import { cardBundle, parseCardChanges, type CardBundleInput } from "../../src/lib/card-files";
import { parseHtmlPage } from "../../src/lib/html-page";
import { pairQuestionSolutions, scratchpadSections, splitProblemSheet, type ScratchpadDraft } from "../../src/lib/problem-sheet";
import { parseReturnedNotebook, type ReturnedFile } from "../../src/lib/roundtrip";
import { normalizeSyncConfig } from "../../src/lib/sync-policy";
import { forecastUsage } from "../../src/lib/usage-forecast";
import type { CardEntity, SectionEntity } from "../../src/lib/types";

interface Request {
  op: "bundle" | "html" | "split" | "sheet" | "review" | "performance";
  name: string;
  text: string;
  pages: { text: string }[];
  answers?: { text: string }[];
  parts: boolean;
  drafts: ScratchpadDraft[];
  source: { attachmentId: string; name: string };
  bundle: CardBundleInput;
  files: ReturnedFile[];
  cards: CardEntity[];
  sections: SectionEntity[];
  timings?: Record<string, number>;
}

export function convert(r: Request) {
  switch (r.op) {
    case "bundle": return cardBundle(r.bundle);
    case "html": return parseHtmlPage(r.text, r.name);
    case "split": return pairQuestionSolutions(splitProblemSheet(r.pages, { splitParts: r.parts }), r.answers ?? []);
    case "sheet": return scratchpadSections(r.drafts, r.source);
    case "review": {
      const cards = r.files.find(f => f.path === "cards.json");
      const notebook = r.files.find(f => f.path === "notebook.json");
      const empty = { changes: [], problems: [] };
      const c = cards ? parseCardChanges(cards.text ?? "", new Map(r.cards.map(c => [c.id, c])), true) : empty;
      const n = notebook ? parseReturnedNotebook(notebook.text ?? "", r.sections, r.files) : empty;
      return { cards: c.changes, pages: n.changes, problems: [...c.problems, ...n.problems] };
    }
    case "performance":
      return {
        resources: forecastUsage(normalizeSyncConfig(r.timings ?? {})).resources,
        samples: (["ink", "follow", "save", "edit"] as const).map(id => ({ id })),
      };
  }
}
