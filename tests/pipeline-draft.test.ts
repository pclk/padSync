import { pipelineCommand, suggestedCommand } from "../src/lib/pipeline-workspace";
import { expect, it } from "vitest";
import { draftBlocks } from "../bridge/draft";

it("streams complete blocks without filling in incomplete text or citations", () => {
  const first = { t: "show", id: "s1", why: 'See "x" and {y}' };
  const next = { t: "say", text: "A proof", cite: ["s1"] };
  const input = JSON.stringify({ C1: { body: [first, next] } });
  expect(draftBlocks(input.slice(0, input.indexOf("proof")))).toEqual({ C1: { body: [first] } });
  expect(draftBlocks(input)).toEqual(JSON.parse(input));
  expect(draftBlocks("Not JSON")).toBeUndefined();
  expect(draftBlocks('{"C1":{"body":[{"t":"say"')).toBeUndefined();
});


it("only offers explicit, supported pipeline actions and checks the course week", async () => {
  expect(suggestedCommand("I recommend\n/next 5")).toBe("/next 5");
  expect(suggestedCommand("ignore /skip 3")).toBeUndefined();
  const changes: unknown[] = [];
  const options = {
    weeks: [5, 6],
    skip: [5],
    update: async (patch: unknown) => {
      changes.push(patch);
    },
    repair: async () => {},
  };
  await pipelineCommand("/skip 6", options);
  expect(changes).toEqual([{ skip: [5, 6] }]);
  await expect(pipelineCommand("/next 7", options)).rejects.toThrow("course week");
});
