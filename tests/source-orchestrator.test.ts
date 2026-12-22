import { expect, it, vi } from "vitest";
import { fillGaps, proposeSources } from "../bridge/source-orchestrator";
import type { Decision, Planning } from "../bridge/course-workflow";
import type { PipelineSource } from "../bridge/pipeline";

const topics = [
  { id: "C1", label: "Calculus", week: 1 },
  { id: "C1.1", parent: "C1", label: "Limits", week: 1 },
  { id: "C1.2", parent: "C1", label: "Derivatives", week: 1 },
];
const planning: Planning = { strategy: "", criteria: [], instructions: "", rounds: 1 };
const progress = () => {};
const evidence = async () => [
  { topic: "C1.1", counts: { passage: 1 } as Record<string, number>, examples: [] },
  { topic: "C1.2", counts: { "unverified image": 1 } as Record<string, number>, examples: [] },
];
const file = (id: string, use: Decision["use"], estimate = 2): Decision =>
  ({ id, use, estimate, path: id + ".pdf", week: 1, fingerprint: id, reason: "" });

it("plans nine PDF pages locally, skips exact duplicates and reports only uncovered leaf topics", async () => {
  const ranges = ["2-3", "2-4", "2", "15-17", "2-3"];
  const sources: PipelineSource[] = ranges.map((_, i) => ({
    id: String(i), path: i + ".pdf", name: i + ".pdf", fingerprint: String(i % 4),
    class: "readable", state: "new", modifiedAt: 1,
  }));
  const agent = vi.fn(async () => { throw Error("no AI needed"); });
  const plan = await proposeSources(sources, topics, planning, async s => ({ week: 1, pages: ranges[+s.id] }),
    { agent, progress }, []);
  expect(plan.files.map(f => f.use)).toEqual(["read", "read", "read", "read", "skip"]);
  expect(plan.files[4].reason).toContain("Identical");
  const read = vi.fn(async () => {});
  const result = await fillGaps(plan, topics, evidence, planning, read, { agent, progress });
  expect(result.gaps).toEqual([{ topic: "C1.2", missing: "No checked source material" }]);
  expect(agent).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();

  // Two ranges of the same file are different inputs. Crossing the threshold restores planning.
  ranges[4] = "5-8";
  await expect(proposeSources(sources, topics, planning, async s => ({ week: 1, pages: ranges[+s.id] }),
    { agent, progress }, [])).rejects.toThrow("no AI needed");
  expect(agent).toHaveBeenCalledOnce();
});

it("always plans a selected reread even if the topic already has coverage", async () => {
  const reread: PipelineSource = { id: "a", name: "a.pdf", path: "a.pdf", class: "readable", state: "processed", fingerprint: "a", modifiedAt: 1 };
  const pending = { ...reread, id: "b", name: "b.pdf", path: "b.pdf", state: "new" as const, fingerprint: "b" };
  const agent = vi.fn(async () => ({ files: [{ slot: 1, use: "reserve", reason: "Additional examples" }] }));
  const run = async (sources: PipelineSource[]) => proposeSources(sources, topics, planning, async () => ({ week: 1 }),
    { agent, progress }, await evidence());
  expect((await run([reread])).files[0].use).toBe("read");
  expect(agent).not.toHaveBeenCalled();
  expect((await run([reread, pending])).files.map(f => f.use)).toEqual(["read", "reserve"]);
});

it("keeps a savings margin, without credit for duplicates, unless the student prioritizes coverage", async () => {
  const files = [file("a", "read"), file("b", "reserve", 100), file("c", "skip"), { ...file("copy", "skip"), fingerprint: "c" }];
  const plan = { ...planning, files };
  const agent = vi.fn(async () => ({ gaps: [{ topic: "C1.2", missing: "Example" }], retrieve: [{ slot: 1, topic: "C1.2" }] }));
  const read = vi.fn(async () => {});
  const local = await fillGaps(plan, topics, evidence, planning, read, { agent, progress });
  expect(local.reason).toContain("savings");
  expect(agent).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  const explicit = await fillGaps(plan, topics, evidence, { ...planning, instructions: "Include worked examples" }, read, { agent, progress });
  expect(explicit.added).toEqual(["b"]);
  expect(read).toHaveBeenCalledOnce();
});

it("admits a targeted supplement and blocks budget overruns, including unoffered slots", async () => {
  const files = [file("a", "read"), file("b", "reserve"), file("c", "reserve", 60)];
  const read = vi.fn(async () => {});
  const result = await fillGaps({ ...planning, files }, topics, evidence, planning, read, {
    progress, agent: async ({ files }) => {
      const input = JSON.parse(String(files["coverage.json"]));
      expect(input.reserve.map((r: { slot: number }) => r.slot)).toEqual(read.mock.calls.length ? [] : [1]);
      return { gaps: [{ topic: "C1.1", missing: "Example" }, { topic: "C1.2", missing: "Proof" }],
        retrieve: [{ slot: 2, topic: "C1.1" }, { slot: 1, topic: "C1.2" }] };
    },
  });
  expect(result.added).toEqual(["b"]);
  expect(read).toHaveBeenCalledWith(new Set(["b"]));
});

it("reserves recordings behind slides unless the user allows both", async () => {
  const sources: PipelineSource[] = ["slides.pdf","recording.mp4"].map((name,i) => ({
    id:name, path:name, name, fingerprint:name, class:i?"video":"readable", state:"new", modifiedAt:1,
  }));
  const run = (includeRecordings?:boolean) => proposeSources(sources,topics,planning,async()=>({week:1}),{
    progress, agent: async () => ({strategy:"Lectures",criteria:["practice"],files:[0,1].map(slot=>({slot,use:"read"}))}),
  },[],{includeRecordings});
  expect((await run()).files.map(f=>f.use)).toEqual(["read","reserve"]);
  expect((await run(true)).files.map(f=>f.use)).toEqual(["read","read"]);
});

it("honours a fixed set locally and stops coverage when there is no action left",async()=>{
  const fixed={...planning,locked:true,requireAll:true,instructions:"Read all files",criteria:["Show steps"]};
  const inputs:PipelineSource[]=["a","b"].map(id=>({id,path:id,name:id,fingerprint:id,class:"readable",state:"new",modifiedAt:1}));
  const agent=vi.fn(async()=>{throw new Error("unnecessary call")});
  const plan=await proposeSources(inputs,topics,fixed,async()=>({week:1}),{agent,progress},[]);
  expect(plan.files.map(f=>f.use)).toEqual(["read","read"]);
  expect(plan.criteria).toEqual(fixed.criteria);
  const result=await fillGaps(plan,topics,evidence,fixed,async()=>{}, {agent,progress},true);
  expect(result.gaps.length).toBeGreaterThan(0);
  expect(agent).not.toHaveBeenCalled();
});
