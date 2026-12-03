// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { markDifferences, splitDifferences } from "@/lib/differences";
import { speakable } from "@/lib/dialogue";

// Where the models differed (src/lib/differences.ts): the block at the end of a lead's reply.

const block = (json: string) => "So R is an equivalence relation. Its classes are the residues mod 3.\n\n```padsync-differences\n" + json + "\n```\n";
const points = JSON.stringify([{
  claim: "Its classes are the residues mod 3.",
  positions: [{ who: "lead", says: "Three classes: 0, 1, 2 mod 3." }, { who: "t1", says: "Only two classes." }],
  decided: "Three: Example 4.2 lists 0, 1 and 2.",
  support: "sources",
}]);

describe("splitDifferences", () => {
  it("takes the block out of the reply and reads its points", () => {
    const { text, points: p } = splitDifferences(block(points));
    expect(text).toBe("So R is an equivalence relation. Its classes are the residues mod 3.");
    expect(p).toEqual([expect.objectContaining({ claim: "Its classes are the residues mod 3.", support: "sources" })]);
    expect(p[0].positions.map((x) => x.who)).toEqual(["lead", "t1"]);
  });

  it("hides a block still being written, and ignores malformed or one-sided points", () => {
    const streaming = "Answer.\n\n```padsync-differences\n[{\"claim\": \"Ans";
    expect(splitDifferences(streaming)).toEqual({ text: "Answer.", points: [] });
    expect(splitDifferences(block('[{"claim": "x", "positions": [{"who": "lead", "says": "a"}]}]')).points).toEqual([]);
    expect(splitDifferences(block('[{"claim": "x", "positions": [{"who": "lead", "says": "a"}, {"who": "t1", "says": "b"}], "support": "very"}]')).points[0].support).toBe("unchecked");
    expect(splitDifferences("No block here.")).toEqual({ text: "No block here.", points: [] });
  });

  it("isn't spoken in a dialogue", () => {
    expect(speakable(block(points))).not.toMatch(/padsync|claim|code is in the chat/);
  });
});

describe("markDifferences", () => {
  it("marks the sentence in the rendered reply, across spacing, once", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>So R is an equivalence relation. Its classes  are the\nresidues mod 3.</p><pre><code>Its classes are the residues mod 3.</code></pre>";
    const { points: p } = splitDifferences(block(points));
    const marks = markDifferences(root, p);
    expect(marks).toHaveLength(1);
    expect(root.querySelector("p mark[data-difference='0']")?.textContent).toBe("Its classes  are the\nresidues mod 3.");
    expect(root.querySelector("pre mark")).toBeNull();
  });
});
