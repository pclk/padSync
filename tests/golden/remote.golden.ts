import { it } from "vitest";
import { dirOf, promptSnippet, readOffer, toneOf, type Action } from "@/components/cards/remote";
import { writeGolden } from "./write";

// The phone-as-remote protocol (src/components/cards/remote.ts), ported in
// ios/Packages/PadModel/Sources/PadModel/Remote.swift.

it("writes remote goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const frames: Record<string, unknown>[] = [
    { token: "t1", stage: "question", title: "4 due · 2 new", snippet: "What is $x$?", labels: { tap: "Show answer", undo: "Undo" } },
    { token: "t2", stage: "answer", title: "x".repeat(130), labels: { left: "Again", right: "Good", bogus: "no" }, hints: { left: "10m", right: "4d" }, tones: { right: "bad", left: "purple" } },
    { token: "t3", stage: "proposal", title: "P", badge: { text: "Remove this card please now", tone: "bad" }, labels: { right: "y".repeat(50) } },
    { token: "t4", stage: "approve", title: "A", badge: { text: "x", tone: "neon" }, labels: "nope", snippet: 5 },
    { token: "t5", stage: "nope", title: "A", labels: {} },
    { stage: "done", title: "A", labels: {} },
    { token: "t7", stage: "done", title: 7, labels: {} },
    { token: "t8", stage: "finish", title: "Finish", snippet: "s".repeat(2100), labels: { tap: "Apply" } },
  ];
  frames.forEach((f, i) => {
    const o = readOffer(f);
    cases.push({ name: `offer-${i}`, input: { op: "offer", frame: f }, output: o ? { ...o, tones: o.tones, tone: Object.fromEntries((["tap", "left", "right", "again", "easy", "undo"] as Action[]).map((a) => [a, toneOf(o, a)])) } : null });
  });
  for (const a of ["tap", "left", "right", "again", "easy", "undo"] as Action[]) cases.push({ name: `dir-${a}`, input: { op: "dir", action: a }, output: dirOf(a) });
  const cards = [
    { type: "basic", front: "Plain question?" },
    { type: "cloze", front: "The {{c1::kernel}} of {{c2::f::map}} is a {{c1::subgroup::kind of set}}." },
    { type: "cloze", front: "z".repeat(700) + " {{c1::a}}" },
    { type: "basic", front: "q".repeat(650) },
  ] as const;
  cards.forEach((c, i) => {
    for (const n of [null, 1, 2]) cases.push({ name: `snippet-${i}-${n}`, input: { op: "snippet", type: c.type, front: c.front, n }, output: promptSnippet(c, n) });
  });
  writeGolden("remote", { source: "src/components/cards/remote.ts" }, cases);
});
