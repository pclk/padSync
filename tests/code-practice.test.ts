import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { checkPractice, practiceBrief } from "../bridge/code-practice";

// Only the app's worker source runs in the VM. Exercises are data for the
// restricted interpreters. The two-client pipeline scenario runs Python.
async function attempt(language: string, code: string, ...inputs: unknown[]) {
  let message: unknown;
  const self = {
    postMessage: (value: unknown) => {
      message = value;
    },
    onmessage: undefined as unknown as (e: unknown) => Promise<void>,
  };
  runInNewContext(readFileSync("src/code-practice/runner.js", "utf8"), { self });
  await self.onmessage({ data: { language, code, inputs } });
  return message;
}

it("runs vector assignments and indexing on independent inputs", async () => {
  expect(await attempt("matlab", "a = x(x>0); y = a.^2;", [-4, 2, 0, 5], [1])).toEqual({
    results: [{ value: [4, 25] }, { value: [1] }],
  });
  expect(await attempt("matlab", "y = x(0)", [2])).toHaveProperty("error");
});
it("runs pipelines on the given log, with no real files or commands", async () => {
  expect(await attempt("shell", 'grep "^ok" app.log | cut -d: -f2 | sort -u', "ok:b\nno:a\nok:c\nok:b\n")).toEqual({
    results: [{ value: "b\nc" }],
  });
  expect(await attempt("shell", "cat app.log | wc -l", "one\ntwo\n")).toEqual({ results: [{ value: "2" }] });
  expect(await attempt("shell", "cat other.log", "")).toHaveProperty("error");
});
it("rejects unsupported objectives, absent evidence and incomplete or duplicate tests", () => {
  expect(practiceBrief({ language: "python", reason: "Run it", cite: ["s1"] }, new Map())).toBeUndefined();
  expect(practiceBrief({ language: "ruby", reason: "Test", cite: ["s1"] }, new Map())).toBeUndefined();
  const test = { input: 1, expected: 2 };
  const write = {
    kind: "write",
    title: "Test",
    task: "Double x",
    hint: "Multiply",
    explanation: "Twice",
    output: "value",
  };
  const validate = (tests: unknown[]) => checkPractice({ title: "Double", questions: [{ ...write, tests }] }, "python");
  expect(() => validate([test])).toThrow("test count");
  expect(() => validate([test, test])).toThrow("duplicate");
  expect(() => validate([test, { input: 2, expected: null }])).toThrow("test");
});
