import { expect, it } from "vitest";
import { ownLayoutProducer, revealContent } from "@/lib/artifacts";
import type { Block } from "@/lib/types";

// The web's side of canonical artifacts (src/lib/artifacts.ts): which layouts are its own, and what
// a reveal chip on an artifact-drawn page shows (the same rule as the iPad's PageReveal.swift).

it("names its own layout by engine and renderer, so only WebKit on a Mac draws a Mac-made page live", () => {
  const safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  const macApp = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) padSync-Mac";
  const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
  expect(ownLayoutProducer(safari)).toMatch(/^webkit-mac:2-/);
  expect(ownLayoutProducer(macApp)).toBe(ownLayoutProducer(safari));
  expect(ownLayoutProducer(chrome)).toMatch(/^other-mac:/);
});

it("shows each chip's hidden part from its block", () => {
  const blocks = [
    { type: "markdown", text: "x" },
    { type: "steps", blankWhy: true, steps: [{ text: "a", why: "because" }, { text: "b" }, { text: "c", why: "so" }] },
    { type: "cloze", text: "The {{$1$}} and {{two}}" },
    { type: "recall", items: [{ q: "q1", a: "a1" }, { q: "q2" }, { q: "q3", a: "a3" }] },
    { type: "glossary", hideDefinitions: true, terms: [{ term: "T", definition: "D", example: "E" }] },
    { type: "steps", steps: [{ text: "a", why: "shown already" }] },
  ] as unknown as Block[];
  expect(revealContent(blocks, 1, 0)).toEqual({ title: "Reasons", markdown: "1. because\n3. so" });
  expect(revealContent(blocks, 2, 0)).toEqual({ title: "Answers", markdown: "1. $1$\n2. two" });
  expect(revealContent(blocks, 3, 1)?.markdown).toBe("a3");
  expect(revealContent(blocks, 4, 0)?.markdown).toBe("**T**: D _e.g._ E");
  expect(revealContent(blocks, 5, 0)).toBeNull();
  expect(revealContent(blocks, 9, 0)).toBeNull();
});
