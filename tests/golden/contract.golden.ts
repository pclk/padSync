import { it } from "vitest";
import { hlcSupersedes, hlcWall, isValidHlc } from "@/lib/hlc";
import { MAX_ROW_BYTES, utf8Bytes } from "@/lib/sync";
import { writeGolden } from "./write";

// The contract corpus (docs/native-app-plan.md 0.6): the rules every runtime must agree on, written
// from the web's implementation and read by the Worker (tests/contract-corpus.test.ts) and the iOS
// store (ios/PadSyncTests/ContractCorpusTests.swift). Stamps, last-writer-wins with tombstones and
// malformed historic stamps, and the row byte budget.

it("writes the contract corpus", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const stamps = [
    "1766000000000-0000-dev1", "1766000000000-0001-dev1", "1766000000000-0000-dev2", "1766000000001-0000-a", "0000000000000-0000-x",
    "1766000000000-0000-" + "w".repeat(80), "1766000000000-0000-" + "w".repeat(81), "1766000000000-0000-dev.tab:3_x-y", "1766000000000-0000-dév",
    "176600000000-0000-dev", "1766000000000-000-dev", "1766000000000-0000-", "", "9999999999999-9999-zzz", "abc", "1766000000000-0000-dev 1",
    "17660000000000-0000-dev", "1766000000000-10000-dev",
  ];
  for (const s of stamps) cases.push({ name: `hlc:${s}`, input: { op: "hlc", hlc: s }, output: { valid: isValidHlc(s), wall: hlcWall(s) ?? null } });
  const pairs: [string, string][] = [
    ["1766000000000-0001-dev1", "1766000000000-0000-dev1"], ["1766000000000-0000-dev1", "1766000000000-0001-dev1"],
    ["1766000000000-0000-dev2", "1766000000000-0000-dev1"], ["1766000000000-0000-dev1", "1766000000000-0000-dev1"],
    ["1766000000000-0000-dev1", "zzz-legacy"], ["1766000000000-0000-dev1", "9999999999999-9999-zzz"], ["bad", "1766000000000-0000-dev1"],
    ["1766000000000-0000-B", "1766000000000-0000-a"], ["1766000000000-0000-a", ""],
  ];
  for (const [incoming, stored] of pairs) cases.push({ name: `wins:${incoming}>${stored}`, input: { op: "supersedes", incoming, stored }, output: hlcSupersedes(incoming, stored) });
  cases.push({ name: "max-row-bytes", input: { op: "const", name: "MAX_ROW_BYTES" }, output: MAX_ROW_BYTES });
  const datas: unknown[] = [{ t: "ascii/slash" }, { t: "émoji 👍🏽 and ZWJ 👩‍👩‍👧", n: 1.5 }, { pts: [1, 2.25, -3] }, { s: "\u0000\u001f\"\\" }, { nested: { deep: [{ x: null }] } }];
  datas.forEach((d, i) => cases.push({ name: `bytes-${i}`, input: { op: "bytes", data: d }, output: utf8Bytes(JSON.stringify(d)) }));
  writeGolden("contract", { source: "src/lib/hlc.ts, src/lib/sync.ts (read by worker/src/core.ts tests and ios/PadSyncTests)" }, cases);
});
