import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { StudyCitations } from "../bridge/study-citations";
import { splitCitations } from "../src/lib/citations";
import { searchLibrary } from "../bridge/library-search";
import { chooseModel, observeLatency, warmEligible } from "../bridge/study-chat";
import { resolvePolicy } from "../bridge/subagent-policy";
import type { ClaimedJob } from "../bridge/lib";

const job: ClaimedJob = { id: "j", kind: "chat", agent: "codex", notebookId: "n", sectionId: null, context: "", image: null, question: "Define a set", subagents: { pref: { warm: true }, disabled: {} } };
const accounts = [
  { id: "codex", agent: "codex", label: "C", models: [{ id: "mini", label: "Small", efforts: [] }] },
  { id: "claude", agent: "claude", label: "A", models: [{ id: "opus", label: "Large", efforts: [] }] },
  { id: "claude_work", agent: "claude", label: "Work", models: [{ id: "pro", label: "Work", efforts: [] }] },
];
it("routes by complexity, remaining plan and measured latency, respecting exclusions", () => {
  const policy = resolvePolicy(accounts, null);
  expect(chooseModel(policy, job, {}, () => 80)?.model).toBe("mini");
  expect(chooseModel(policy, { ...job, question: "Prove this" }, {}, () => 80)?.model).toBe("opus");
  expect(chooseModel(policy, job, {}, a => a === "codex" ? 0 : 80)?.model).toBe("opus");
  expect(chooseModel(policy, job, { model: "opus" }, () => 80, true)?.model).toBe("mini");
  expect(chooseModel(policy, job, {}, () => 0)).toBeUndefined();
  expect(chooseModel(policy, { ...job, subagents: { pref: null, disabled: { codex: ["mini"] } } }, {}, () => 80)?.model).toBe("opus");
  observeLatency("codex/mini", 20000);
  observeLatency("claude/opus", 500);
  expect(chooseModel(policy, job, {}, () => 80)?.model).toBe("opus");
});
it("only warms plain typed Codex turns", () => {
  expect(warmEligible(job, {})).toBe(true);
  expect(warmEligible(job, { webSearch: true })).toBeFalsy();
  expect(warmEligible(job, { allowCode: true })).toBeFalsy();
  expect(warmEligible({ ...job, files: [{ path: "notes.md", mime: "text/plain" }] }, {})).toBeFalsy();
  expect(warmEligible({ ...job, subagents: undefined }, {})).toBeFalsy();
});
it("searches notes and extracted pages across courses, ignoring symlinks and hidden files", async () => {
  const root = await mkdtemp(join(tmpdir(), "study-test-"));
  try {
    const cache = join(root, "A", ".padsync", "text");
    await mkdir(cache, { recursive: true });
    await mkdir(join(root, "B"));
    await writeFile(join(cache, "1".repeat(64) + ".json"), JSON.stringify({ pages: ["abc", "Bayes rule"] }));
    await writeFile(join(root, "B", "lecture.md"), "Bayes theorem");
    await writeFile(join(root, "B", ".secret"), "Bayes private");
    await symlink(join(root, "B", ".secret"), join(root, "B", "link.md"));
    const result = await searchLibrary(root, "bayes", new AbortController().signal);
    expect(result.hits).toHaveLength(2);
    expect(result.hits).toContainEqual(expect.objectContaining({ course: "A", page: 2 }));
    expect(JSON.stringify(result)).not.toContain("private");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("binds citations to actual excerpts and page IDs, preserving other valid anchors", () => {
  const refs = new StudyCitations();
  const token = refs.register("notes.md", "A forest has n-c edges.\n```");
  const page = refs.register("Definitions", "Tree", { notebook: "Book", notebookId: "nb", page: "p", title: null, excerpt: "Tree" });
  const answer = refs.finish(token + " " + page + ' [cite:c1] [cite:src99]\n\n```padsync-citations\n{"src1":{"kind":"section","label":"wrong"},"c1":{"kind":"pdf","page":1,"label":"textbook"}}\n```');
  const { anchors, text } = splitCitations(answer);
  expect(anchors.get("src1")).toEqual({ kind: "excerpt", label: "notes.md", quote: "A forest has n-c edges.\n```" });
  expect(anchors.get("src2")).toMatchObject({ kind: "section", notebookId: "nb", sectionId: "p" });
  expect(anchors.get("c1")?.kind).toBe("pdf");
  expect(text).not.toContain("src99");
});
