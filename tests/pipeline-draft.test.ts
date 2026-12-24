import { pipelineCommand, suggestedCommand } from "../src/lib/pipeline-workspace";
import { expect, it } from "vitest";
import { draftBlocks } from "../bridge/draft";

it("streams complete blocks without filling in incomplete text or citations", () => {
  const first = { t: "show", id: "s1", why: 'See "x" and {y}' };
  const next = { t: "say", text: "A proof", cite: ["s1"] };
  const input = JSON.stringify({ C1: { body: [first, next] } });
  expect(draftBlocks(input.slice(0, input.indexOf("proof")))).toEqual({
    C1: { body: [first] },
  });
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
  const requests: unknown[] = [];
  await pipelineCommand("/create 5 build a quiz", {
    ...options,
    create: async (n, description) => requests.push([n, description]),
  });
  expect(requests).toEqual([[5, "build a quiz"]]);
  expect(suggestedCommand("/create 5 build a quiz")).toBe("/create 5 build a quiz");
  expect(suggestedCommand("/revise 6 shorter proofs")).toBe("/revise 6 shorter proofs");
  await pipelineCommand("/revise 6 shorter proofs", { ...options, revise: async (n, change) => requests.push([n, change]) });
  expect(requests[1]).toEqual([6, "shorter proofs"]);
  await expect(pipelineCommand("/revise 7 shorter", { ...options, revise: async () => {} })).rejects.toThrow("/revise WEEK CHANGES");
  await pipelineCommand("/skip 6", options);
  expect(changes).toEqual([{ skip: [5, 6] }]);
  await expect(pipelineCommand("/next 7", options)).rejects.toThrow("course week");
});

import { wakeDue } from "../bridge/course-wake";

it("wakes on unfinished jobs and once per scheduled day even after sleeping past the time", () => {
  const now = new Date(2026, 11, 14, 9, 30);
  expect(wakeDue({ days: [{ time: "09:31" }] }, now)).toBe(false);
  expect(wakeDue({ days: [{ time: "09:30" }] }, now)).toBe(true);
  expect(wakeDue({ days: [{ time: "08:00", last: "2026-12-14" }] }, now)).toBe(false);
  expect(wakeDue({ days: [{ time: "08:00", last: "2026-12-13" }] }, now)).toBe(true);
  expect(wakeDue({ days: [{ time: "bad" }] }, now)).toBe(false);
  expect(wakeDue({ pending: true }, now)).toBe(true);
});
