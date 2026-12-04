import { expect, it } from "vitest";
import { mergeTurns, pollCursor, uploadSpecs } from "@/lib/chat-api";
import type { Turn } from "@/lib/chat-types";
it("emoji and math italic survive several streaming polls", () => {
  let turns: Turn[] = [];
  for (const [i, output] of ["Hi 😀", "Hi 😀 𝑥", "Hi 😀 𝑥 done"].entries()) {
    const offset = i ? Array.from(turns[0].output).length : 0;
    turns = mergeTurns(turns, [
      {
        turn: 1,
        output: Array.from(output).slice(offset).join(""),
        outputOffset: offset,
        updatedAt: String(i),
        status: "running",
      } as Turn,
    ]);
    expect(turns[0].output).toBe(output);
    // turn:outputLength:thinkingLength:outputRev:thinkingRev
    expect(pollCursor(turns)).toBe(`1:${Array.from(output).length}:0:0:0`);
  }
});
it("upload specs reject unsupported types", () => {
  expect(() =>
    uploadSpecs([
      { path: "x.exe", mime: "application/octet-stream", base64: "QQ==" },
    ]),
  ).toThrow(/image|PDF/);
});
// Uploading through the inputs route: tests/worker-api-chat.test.ts.
