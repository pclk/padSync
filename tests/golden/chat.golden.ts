import { it } from "vitest";
import { mergeTurns, pollCursor } from "@/lib/chat-api";
import { HINTS_FENCE, splitHintLadder } from "@/lib/hints";
import type { Turn } from "@/lib/chat-types";
import { rng, writeGolden } from "./write";

// The reply viewer's streaming (src/lib/chat-api.ts mergeTurns, pollCursor) and hint replies
// (src/lib/hints.ts splitHintLadder), ported in ios/Packages/PadModel/Sources/PadModel/ChatTurns.swift.
// Offsets count code points, so the texts carry emoji, ZWJ sequences and combining marks.

const PIECES = ["Hello ", "x² ", "👩‍🔬 ", "é", "é ", "∫", "🇸🇬", "\n\n", "$a+b$ ", "word ", "🙂"];

it("writes chat goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const r = rng(11);
  const text = (n: number) => Array.from({ length: n }, () => PIECES[Math.floor(r() * PIECES.length)]).join("");
  for (let k = 0; k < 40; k++) {
    // A server's view of a thread's turns, and the responses a device receives (some stale, some
    // deltas, some cut from another revision), merged one after another.
    const full: Turn[] = [];
    const steps: Turn[][] = [];
    let rev = 1;
    const n = 1 + Math.floor(r() * 3);
    for (let t = 0; t < n; t++) full.push({ jobId: `j${t}`, turn: t, question: `Q${t}`, context: null, attachments: [], agent: "claude", options: {}, status: "running", output: "", outputOffset: 0, thinking: "", thinkingOffset: 0, error: null, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: `2026-12-07T00:00:0${t}.000Z`, rev: rev++, outputRev: 0, thinkingRev: 0, finishedAt: null, resultFiles: [] } as unknown as Turn);
    let prev: Turn[] = [];
    for (let s = 0; s < 8; s++) {
      const batch: Turn[] = [];
      for (const t of full) {
        if (r() < 0.3) continue;
        const known = prev.find((p) => p.turn === t.turn);
        if (r() < 0.12) { t.outputRev = (t.outputRev ?? 0) + 1; t.output = text(2); }
        else t.output += text(1 + Math.floor(r() * 3));
        if (r() < 0.4) t.thinking = (t.thinking ?? "") + text(1);
        if (r() < 0.08) t.thinkingRev = (t.thinkingRev ?? 0) + 1;
        if (s === 7 || r() < 0.1) t.status = "done";
        t.rev = rev++;
        t.updatedAt = `2026-12-07T00:01:${String(10 + s).padStart(2, "0")}.${String(t.turn).padStart(3, "0")}Z`;
        const sent = { ...t };
        // A delta from what this device had (or, now and then, from a wrong offset or revision).
        if (known && r() < 0.6) {
          const offset = r() < 0.1 ? Array.from(known.output).length + 3 : Array.from(known.output).length;
          sent.outputOffset = Math.min(offset, Array.from(t.output).length + 3);
          sent.output = Array.from(t.output).slice(sent.outputOffset).join("");
          if (r() < 0.1) sent.outputRev = (sent.outputRev ?? 0) + 7;
          const toff = Array.from(known.thinking ?? "").length;
          if (r() < 0.7) { sent.thinkingOffset = toff; sent.thinking = Array.from(t.thinking ?? "").slice(toff).join(""); }
        }
        // A stale copy of an older revision now and then.
        if (r() < 0.1) sent.rev = (known?.rev ?? 0) - 1;
        if (r() < 0.05) delete (sent as Partial<Turn>).rev;
        batch.push(sent);
      }
      if (r() < 0.3) batch.reverse();
      steps.push(batch);
      prev = mergeTurns(prev, batch);
    }
    let acc: Turn[] = [];
    const outs = steps.map((b) => { acc = mergeTurns(acc, b); return { turns: acc, cursor: pollCursor(acc) }; });
    cases.push({ name: `merge-${k}`, input: { op: "merge", steps }, output: outs });
  }
  const hintOutputs = [
    `Here's a nudge.\n\`\`\`${HINTS_FENCE}\n{"groundedIn":"your step 2","steps":[{"prompt":" What is n? ","kind":"question"},{"prompt":"Try odd n"},{"prompt":"","kind":"nudge"},{"prompt":"Use induction","kind":"next_step"},{"prompt":"x","kind":"weird"}]}\n\`\`\`\nAfter.`,
    `\`\`\`${HINTS_FENCE}\n{"steps":[{"prompt":"one"`,
    `\`\`\`${HINTS_FENCE}\nnot json\n\`\`\``,
    `\`\`\`${HINTS_FENCE}\n{"steps":[1,2,3,4,5,6,7,8].map}\n\`\`\``,
    `\`\`\`${HINTS_FENCE}\n{"steps":[{"prompt":"a"},{"prompt":"b"},{"prompt":"c"},{"prompt":"d"},{"prompt":"e"},{"prompt":"f"},{"prompt":"g"}]}\n\`\`\``,
    "1. First think about parity.\n2. Then the base case.\n3) And the step.",
    "- one\n- two",
    "Just one paragraph.",
    "Para one.\n\nPara two.\n\n\nPara three 👩‍🔬.",
    "",
    "   ",
    "Prose before\n1. item a\n2. item b",
  ];
  for (const [i, o] of hintOutputs.entries()) {
    for (const streaming of [false, true]) cases.push({ name: `hint-${i}-${streaming}`, input: { op: "hint", output: o, streaming }, output: splitHintLadder(o, { streaming }) });
  }
  writeGolden("chat", { source: "src/lib/chat-api.ts, src/lib/hints.ts" }, cases);
});
