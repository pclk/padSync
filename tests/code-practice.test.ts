import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { checkedActivity, checkPractice, practiceBrief, practiceExample } from "../bridge/code-practice";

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

it("distinguishes matrix operations from dotted arithmetic and reads literal rows", async () => {
  expect(await attempt("matlab", "p = [4 10 3]; y = x .* p + 2;", [1, 2, 3])).toEqual({results:[{value:[6,22,11]}]});
  expect(await attempt("matlab", "w=[1,10,2,5]; y=w.*x.^2", [3,2,4,1])).toEqual({results:[{value:[9,40,32,5]}]});
  for (const code of ["y=x^3", "y=x*x", "y=x/x", "y=[1 2;3]", "y=[12foo]"])
    expect(await attempt("matlab", code, [1,2,3])).toHaveProperty("error");
  expect(await attempt("matlab", "y=-x.^2", [2,-3])).toEqual({results:[{value:[-4,-9]}]});
  expect(await attempt("matlab", "y=x^2", [[1,2],[3,4]])).toEqual({results:[{value:[[7,10],[15,22]]}]});
  expect(await attempt("matlab", "y=dot(x,[1 -2 3])", [2,3,4])).toEqual({results:[{value:8}]});
  expect(await attempt("matlab", "y=cross(x,[0 1 0])", [1,0,0])).toEqual({results:[{value:[0,0,1]}]});
  expect(await attempt("matlab", "A=reshape(1:4,2,2)'; y=A*eye(size(A))", [1])).toEqual({results:[{value:[[1,2],[3,4]]}]});
});

it("uses stepped ranges and the proper end for linear, row and column indices", async () => {
  expect(await attempt("matlab","y=(1:3:x)'",8)).toEqual({results:[{value:[[1],[4],[7]]}]});
  expect(await attempt("matlab","y=x(2:end)",[4,5,6])).toEqual({results:[{value:[5,6]}]});
  const a = [[1,2,3],[4,5,6]];
  expect(await attempt("matlab","y=x(end, end:-1:1)",a)).toEqual({results:[{value:[6,5,4]}]});
  expect(await attempt("matlab","y=x(3:end-1)",a)).toEqual({results:[{value:[2,5,3]}]});
  expect(await attempt("matlab","y=x([1,end],end)",a)).toEqual({results:[{value:[[3],[6]]}]});
  for (const code of ["y=1:0:6","y=1:2:300","y=1:end"]) expect(await attempt("matlab",code,a)).toHaveProperty("error");
});

it("compares function and operator results and reduces logical values by column", async () => {
  expect(await attempt("matlab","a=abs(x); y=[plus(a,3) a+3]",-5)).toEqual({results:[{value:[8,8]}]});
  expect(await attempt("matlab","y=isequal(x,x')",[1,2])).toEqual({results:[{value:false}]});
  expect(await attempt("matlab","y=isequal(plus(x,2),x+2)",[1,2])).toEqual({results:[{value:true}]});
  expect(await attempt("matlab","y=[any(x>0);all(x>0)]",[[1,0],[2,3]])).toEqual({results:[{value:[[true,true],[true,false]]}]});
});

it("checks the whole augmented matrix and rejects singular solves", async () => {
  expect(await attempt("matlab", "A=[1 2; 2 4]; y=rref([A x]);", [[4],[3]], [[4],[8]])).toEqual({
    results:[{value:[[1,2,0],[0,0,1]]},{value:[[1,2,4],[0,0,0]]}],
  });
  for (const code of ["y=inv(x)", "y=x\\[4;3]"])
    expect(await attempt("matlab", code, [[1,2],[2,4]])).toHaveProperty("error");
  for (const code of ["y=x\\[2;-1]", "y=inv(x)*[2;-1]", "R=rref([x [2;-1]]);y=R(:,end)"])
    expect(await attempt("matlab", code, [[0,1],[1,0]])).toEqual({results:[{value:[[-1],[2]]}]});
});

it("runs only the private reference, verifies each case and requires a real permutation", async () => {
  const step = { title: "Check", task: "Solve", hint: "Reduce", explanation: "Classify", output: "value" };
  const run = (q: object) => checkedActivity({title:"Case",questions:[{...step,...q}]},"matlab");
  const question = { kind:"arrange", parts:["y=A*x;", "A=[0 1;1 0];"], order:[1,0],
    tests:[{input:[[3],[2]],expected:[[2],[3]]}] };
  expect((await run(question)).questions[0]).not.toHaveProperty("order");
  await expect(run({...question,order:[0,1]})).rejects.toThrow("Unknown name");
  await expect(run({...question,order:[0,0]})).rejects.toThrow("order");
  const write = {kind:"write", solution:"y=x.^3", tests:[{input:[1,2],expected:[1,8]},{input:[2,3],expected:[8,27]}]};
  expect((await run(write)).questions[0]).not.toHaveProperty("solution");
  await expect(run({...write,solution:"y=[1 8]"})).rejects.toThrow("disagrees");
  await expect(run({...write,solution:"y=x^3"})).rejects.toThrow("square matrix");
  await expect(run({...write,solution:undefined})).rejects.toThrow();
});

it("preflights Python and log exercises without host JS or shell access", async () => {
  const step = {kind:"edit",title:"Check",task:"Run",hint:"Edit",explanation:"Result",starter:"x",output:"print"};
  const run = (solution:string, language:"shell"|"python") => checkedActivity({title:"Check",questions:[
    {...step,solution,tests:[{input:"log", expected:"log"}]},
  ]},language);
  await expect(run("print(x)","python")).resolves.toHaveProperty("questions");
  await expect(run("import js\nprint(js.process)","python")).rejects.toThrow();
  await expect(run("cat app.log","shell")).resolves.toHaveProperty("questions");
  await expect(run("cat other.log","shell")).rejects.toThrow();
});

it("can recover an activity for a programming lab without relying on its course name", () => {
  const section = {concept:"B3",body:[{t:"say" as const,text:"~~~matlab\nA = [1 2;3 4];\ny = inv(A);\n~~~",cite:["lab"]}],recall:[],problems:[]};
  const evidence = new Map([["lab",{ id:"lab",concepts:["B3"],sourceName:"Fieldwork",sourceId:"file",
    sourcePath:"field.pdf",kind:"passage" as const,sourceClass:"readable" as const,quote:"Compute the inverse."}]]);
  expect(practiceExample(new Map([["B3",section]]),evidence)).toMatchObject({id:"B3",brief:{language:"matlab",cite:["lab"]}});
  expect(practiceExample(new Map([["B3",section]]),new Map())).toBeUndefined();
});
