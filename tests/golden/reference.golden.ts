import { it } from "vitest";
import { shingleOverlap, shingles } from "../../bridge/pairs";
import { matchOrigins, sheetProblems, type ReferenceProblem } from "@/lib/reference-practice";
import type { SectionEntity } from "@/lib/types";
import { writeGolden } from "./write";

// A Reference problem's sheet page, found by its wording (src/lib/reference-practice.ts, FT-036),
// ported in ios/Packages/PadModel/Sources/PadModel/ReferencePractice.swift.

it("writes reference goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const texts = [
    "Evaluate $\\int_0^1 x e^x\\,dx$ using integration by parts.",
    "Show that the series $\\sum_{n=1}^\\infty \\frac{1}{n^2}$ converges.",
    "Short",
    "Prove that every bounded monotone sequence of real numbers converges to a limit.",
    "Ünïcødé wörds and 漢字 with numbers 12 34 56 78",
    "",
  ];
  for (const [i, t] of texts.entries()) cases.push({ name: `shingles-${i}`, input: { op: "shingles", text: t }, output: [...shingles(t)].sort() });
  cases.push({ name: "overlap", input: { op: "overlap", a: texts[0], b: "Using integration by parts, evaluate $\\int_0^1 x e^x\\,dx$ carefully." }, output: shingleOverlap(shingles(texts[0]), shingles("Using integration by parts, evaluate $\\int_0^1 x e^x\\,dx$ carefully.")) });
  const section = (id: string, notebookId: string, kind: string | undefined, title: string | undefined, text: string, deleted = 0) =>
    ({ id, notebookId, kind: "section", parentId: "", hlc: "1", deleted, data: { order: 0, blocks: text ? [{ type: "markdown", text }] : [], template: "lines", minHeight: 0, createdAt: 0, ...(kind ? { kind } : {}), ...(title ? { title } : {}) } }) as unknown as SectionEntity;
  const sections = [
    section("s1", "sheet4", "problem", "Q1", texts[0]),
    section("s2", "sheet4", "problem", "Q2", texts[1]),
    section("s3", "sheet4", "explanation", "Notes", texts[3]),
    section("s4", "sheet4", "problem", "Q3", texts[3], 1),
    section("s5", "sheet5", "problem", "q4", texts[3]),
    section("s6", "sheet5", "problem", "Q5", ""),
  ];
  const sheets = sheetProblems(sections);
  cases.push({ name: "sheet-problems", input: { op: "sheets", sections }, output: sheets });
  const problems: ReferenceProblem[] = [
    { unitId: "u1", title: "1.", text: "Use integration by parts to evaluate $\\int_0^1 x e^x\\,dx$." },
    { unitId: "u2", title: "2.", text: "Prove: every bounded monotone sequence of real numbers converges to a limit." },
    { unitId: "u3", title: "3.", text: "Something else entirely about matrices and determinants here." },
    { unitId: "u4", title: "4.", text: "Evaluate $\\int_0^1 x e^x\\,dx$ using integration by parts." },
  ];
  cases.push({ name: "match", input: { op: "match", problems, sheets }, output: Object.fromEntries(matchOrigins(problems, sheets)) });
  writeGolden("reference", { source: "src/lib/reference-practice.ts, bridge/pairs.ts" }, cases);
});
