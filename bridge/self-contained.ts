// A study page holds everything it talks about: the student never has to find a slide, open the book
// or ask someone (docs/developer/10-courses-and-pipeline.md, "Nothing to look up"). The pages are built that way
// (bridge/pages.ts); this keeps the AI's words to it. A sentence that only sends the student
// somewhere else is left out, and what code can't put right is reported with the run.
// Erasable TypeScript only (see lib.ts).

import type { PageSemantic, SemNode } from "./page-tree.ts";
import { fenceParts, proseOnly } from "./code-fences.ts";

/** Told to every writer (bridge/compose.ts). */
export const SELF_CONTAINED =
  "The student opens only this page. It must stand alone without requiring another file, website, recording or person.";

const PLACE = String.raw`(?:slides?|text ?book|book|lecture notes?|notes|lectures?|recordings?|handouts?|pdf|website|(?:reference|lesson) page|overview page|solution manual|answer key|course (?:files?|materials?|page|site)|sources page|slide \d+|page \d+|pp?\. ?\d+|section \d+(?:\.\d+)*|chapter \d+)`;
const GO = String.raw`(?:see|refer(?: back)? to|consult|look (?:at|up|in|back at)|go (?:back )?to|turn to|re-?read|read|open|watch|revisit|return to|check)`;
const WHICH = String.raw`(?:the |your |its |this |that |these |those )?(?:(?:original|full|course|lecture|lecturer's|printed|week's|weekly|relevant|corresponding) )*`;
/** An instruction to go somewhere: at the start of a sentence or clause, or "you should …". */
const ELSEWHERE = new RegExp(String.raw`(?:^|[(;:,]\s*|\b(?:please|then|and|or|you (?:can|should|could|may|must|will)|you(?:'ll| will)? (?:need|want|have) to|for (?:more|details|the (?:full|complete|rest|proof|answer)[^,.;]*),?)\s+)${GO}\s+${WHICH}${PLACE}\b`, "i");
const ASK = /\b(?:ask|check with|talk to) (?:your|the|a) (?:lecturer|tutor|teacher|professor|instructor|ta|classmates?)\b/i;
const HAS_IT = /\bthe (?:reference|lesson|overview|sources page|textbook|slides?|recording) (?:has|have|gives?|shows?|contains?) (?:the|its|an?) (?:answer|solution|proof|details?|rest|full)\b/i;

/** Whether these words send the student somewhere other than this page. */
export const sendsElsewhere = (text: string) => ELSEWHERE.test(text.trim()) || ASK.test(text) || HAS_IT.test(text);

/**
 * The text without what only sends the student elsewhere: a "(see slide 14)", or a whole sentence
 * that says nothing more. A sentence with maths or an unfinished thought stays (selfContainedGaps
 * reports it).
 */
export function selfContained(text: string): string {
  // A comment or a string literal may itself say "see slide 3".
  const parts = fenceParts(text);
  if (!parts.some(p => p.code !== undefined)) return cleanProse(text);
  return parts.map(({ raw, code }) => code === undefined ? cleanProse(raw).trim() : raw).filter(Boolean).join("\n");
}

function cleanProse(text: string): string {
  if (!sendsElsewhere(text) && !/\((?:see|cf\.?|refer to)\b/i.test(text)) return text;
  const trimmed = text.replace(/\s*\(([^()\\]{3,90})\)/g, (m, inside: string) => (sendsElsewhere(inside) ? "" : m));
  // Not inside \( … \) or \[ … \], where a full stop ends nothing.
  const parts = trimmed.split(/(\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])/);
  const marked = parts.map((p, i) => (i % 2 ? p : p.replace(/([.!?])(\s+)(?=[A-Z"“])/g, "$1$2\u0000"))).join("");
  return marked.split("\u0000").filter((s) => s.includes("\\") || !sendsElsewhere(s)).join("").trim();
}

/** Words about a picture the student should be looking at. */
export const POINTS_AT_PICTURE = /\b(?:diagrams?|figures?|pictures?|pictured|screenshots?|sketch(?:es)?|drawings?|drawn|illustrations?|images?|photos?|panels?|(?:the|this|that) (?:graph|plot|chart|slide|table|map)|(?:shown|labelled|plotted|graphed|highlighted) (?:above|below|here|on|in|beside))\b/i;
/** Only the plain claims: "the image of f" is maths, and "the slide" may be named as where a rule comes from. */
const NEEDS_PICTURE = /\b(?:(?:the|this|these) (?:diagrams?|pictures?|screenshots?|sketch(?:es)?|drawings?|illustrations?|photos?)|(?:plotted|graphed|pictured|drawn) (?:above|below|here|beside))\b/i;
/** Unless the same words bring a table or a formula on its own line, which is then what is shown. */
const SHOWN = /\b(?:shown|labelled|highlighted) (?:above|below|here|beside)\b/i;
const SHOWS_ITSELF = /^\s*\||\\\[/m;

/** Whether these words only make sense beside a picture. */
export const needsPicture = (text: string) => NEEDS_PICTURE.test(text) || (SHOWN.test(text) && !SHOWS_ITSELF.test(text));

/** What a page would still make the student go and find, for the run's notes: normally nothing. */
export function selfContainedGaps(sections: { semantic: PageSemantic; html: string }[]): string[] {
  const out: string[] = [];
  for (const { semantic, html } of sections) {
    const where = semantic.concept || semantic.title;
    const say = (what: string, text: string) => out.push(`${where}: ${what} ("${text.replace(/\s+/g, " ").slice(0, 80)}${text.length > 80 ? "…" : ""}")`);
    const pictured = /<(?:img|svg|table)\b/.test(html);
    let step = 0;
    const visit = (n: SemNode) => {
      if (n.k === "claim" || n.k === "question" || n.k === "frame") {
        const prose = proseOnly(n.text);
        if (n.k === "claim") for (const m of prose.matchAll(/(?:^|\n)\s*[#*_\d. )-]*step\s+(\d+)\b/gi)) {
          const next = Number(m[1]);
          if (step && next > step + 1) say("skips from Step " + step + " to Step " + next, n.text);
          step = next;
        }
        if (sendsElsewhere(prose)) say("sends you somewhere else", n.text);
        else if (n.k !== "frame" && !pictured && needsPicture(prose)) say("mentions a picture its sources don't have", n.text);
      }
      n.children?.forEach(visit);
    };
    semantic.nodes.forEach(visit);
    const unshown = html.match(/<p class="cite original"/g)?.length;
    if (unshown) out.push(`${where}: ${unshown} picture${unshown === 1 ? " is" : "s are"} named but not shown`);
    if (/<details\b[^>]*>\s*<summary\b[^>]*>(?:(?!<\/summary>)[\s\S])*<\/summary>\s*<\/details>/.test(html)) out.push(`${where}: a drop-down with nothing in it`);
  }
  return out;
}
