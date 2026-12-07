import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { hlcSupersedes, isValidHlc, MAX_ROW_BYTES, utf8Bytes } from "../worker/src/core";

// The Worker against the contract corpus (docs/native-app-plan.md 0.6), the same file the web
// writes (tests/golden/contract.golden.ts) and the iOS store reads (ContractCorpusTests.swift).
const corpus = JSON.parse(readFileSync(path.resolve(__dirname, "../ios/Packages/PadModel/Tests/PadModelTests/Golden/contract.json"), "utf8")) as { cases: { name: string; input: Record<string, unknown>; output: unknown }[] };

it("the Worker agrees with the contract corpus", () => {
  expect(corpus.cases.length).toBeGreaterThan(20);
  for (const c of corpus.cases) {
    const i = c.input;
    if (i.op === "hlc") expect(isValidHlc(i.hlc as string), c.name).toBe((c.output as { valid: boolean }).valid);
    else if (i.op === "supersedes") expect(hlcSupersedes(i.incoming as string, i.stored as string), c.name).toBe(c.output);
    else if (i.op === "const") expect(MAX_ROW_BYTES).toBe(c.output);
    else if (i.op === "bytes") expect(utf8Bytes(JSON.stringify(i.data)), c.name).toBe(c.output);
  }
});
