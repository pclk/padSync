import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { courseRequest } from "../bridge/lib";
import { restrictedAccess, runCourseTool } from "../bridge/course-client";
import { courseTools, parseCourseCall } from "../bridge/course-tools";

it("requires an explicit current typed course request and isolates the course MCP surface", () => {
  const job = { kind: "chat" as const, question: "/course @browser process my week" };
  expect(courseRequest(job)).toBe("browser");
  expect(courseRequest({ ...job, question: "/course list courses" })).toBe("mac");
  for (const question of ["Here is /course approve", "/coursework go", "/study /course approve"])
    expect(courseRequest({ ...job, question })).toBeUndefined();
  for (const options of [{ dialogue: true }, { followup: true }]) expect(courseRequest({ ...job, options })).toBeUndefined();
  expect(restrictedAccess("full","read")).toBe("read");
  expect(() => restrictedAccess("off","full")).toThrow("Enable");
  expect(() => parseCourseCall("get_job_status", { courseId: "abc", jobId: ".." }, "full")).toThrow();
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n";
  const r = spawnSync(process.execPath, ["bridge/harness-mcp.ts"], {
    input, encoding: "utf8", env: { ...process.env, PADSYNC_STUDY_TOOLS: "courses:read" },
  });
  expect(r.status, r.stderr).toBe(0);
  const tools = JSON.parse(r.stdout).result.tools;
  expect(tools).toHaveLength(courseTools("read").length);
  expect(tools.map((t: { name: string }) => t.name)).toContain("list_sources");
  for (const t of tools) expect(() => parseCourseCall(t.name, {}, "off")).toThrow("access");
  expect(tools.map((t: { name: string }) => t.name)).not.toContain("apply_changes");
});

it("keeps imports local, refuses links, traversal, overwrites and changed versions, and reads the matching original", async () => {
  const root = await mkdtemp(join(tmpdir(), "padsync-course-"));
  try {
    const text = "Week one";
    const path = "Week 1/notes.md";
    const fingerprint = createHash("sha256").update(text).digest("hex");
    const api = { courseTool: vi.fn(async () => ({ result: { code: "ABC", path, fingerprint, kind: "readable" } })) };
    const cfg = { sources: { root }, server: "", token: "" };
    const add = (path: string) => runCourseTool(api, cfg, "mac", "full", "import_course_file", { courseId: "abc", path, text });
    const read = () => runCourseTool(api, cfg, "mac", "read", "inspect_source", { courseId: "abc", file: "id", view: "text", fingerprint });
    expect((await add(path)).isError).toBeFalsy();
    expect(JSON.stringify(api.courseTool.mock.calls)).not.toContain(text);
    expect(await readFile(join(root, "ABC", path), "utf8")).toBe(text);
    expect(JSON.parse((await read()).text)).toMatchObject({ text, total: 1 });
    await writeFile(join(root, "lecture.pdf"), "Lecture slides");
    const copy = (attachment: string, paths?: string[]) => runCourseTool(api, cfg, "mac", "full", "import_course_file",
      { courseId: "abc", path: "Lecture.pdf", attachment }, undefined, { dir: root, paths });
    expect((await copy("../lecture.pdf")).isError).toBe(true);
    expect((await copy("lecture.pdf", ["other.pdf"])).isError).toBe(true);
    expect((await copy("lecture.pdf", ["lecture.pdf"])).isError).toBeFalsy();
    expect(await readFile(join(root, "ABC", "Lecture.pdf"), "utf8")).toBe("Lecture slides");
    expect((await copy("lecture.pdf")).isError).toBe(true);
    await symlink(root, join(root, "ABC", "linked"));
    for (const bad of [path, "/bad.md", "../bad.md", "linked/bad.md", ".padsync/cache.md"])
      expect((await add(bad)).isError).toBe(true);
    await rm(join(root, "ABC", path));
    await symlink(join(root, "other.md"), join(root, "ABC", path));
    expect((await read()).isError).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("sends handwriting JPEGs as MCP images", async () => {
  const api = { courseTool: async () => ({ result: { image: "YWJj", reason: "Check" } }) };
  const r = await runCourseTool(api, { server: "", token: "" }, "browser", "read", "list_handwriting", { courseId: "c", id: "i" });
  expect(r).toEqual({ text: '{"reason":"Check"}', images: [{ mime: "image/jpeg", base64: "YWJj" }] });
});

it("starts a standalone MCP client with a read ceiling and serves JSON commands without exposing credentials", async () => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-device-token" || req.url !== "/api/bridge/courses") {
      res.writeHead(401).end();
      return;
    }
    let body = "";
    for await (const part of req) body += part;
    if (body) requests.push(JSON.parse(body));
    res.end(JSON.stringify(body ? { result: [{ code: "Test" }] } : { access: "full" }));
  }).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  const run = (args: string[], input = "") => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, ["bridge/course-mcp.ts", "--browser", "--read-only", ...args], {
      timeout: 5000, env: { ...process.env, PADSYNC_SERVER: "http://127.0.0.1:" + port, PADSYNC_TOKEN: "test-device-token",
        PADSYNC_BRIDGE_CONFIG: "/dev/null" },
    }, (err, output) => err ? reject(err) : resolve(output));
    child.stdin!.end(input);
  });
  try {
    const out = await run([], ["initialize", "tools/list", "tools/call"].map((method, id) =>
      JSON.stringify({ jsonrpc: "2.0", id, method, params: { name: "list_courses" } }) + "\n").join(""));
    expect(out).not.toContain("test-device-token");
    const replies = out.trim().split("\n").map(line => JSON.parse(line).result);
    expect(replies[1].tools.map((t: { name: string }) => t.name)).not.toContain("create_course");
    expect(JSON.parse(replies[2].content[0].text)).toEqual([{ code: "Test" }]);
    expect(JSON.parse(await run(["list_courses"]))).toEqual([{ code: "Test" }]);
    expect(requests).toEqual(Array(2).fill({ target: "browser", name: "list_courses", args: {} }));
  } finally { server.close(); }
});

it("follows a complete unattended run, applies only its own previews and stops at every unapproved gate", async () => {
  const { updateCourse } = await import("../bridge/course-update");
  const courseId = "CS101";
  const run = async (opts: { approveTopics?: boolean; approvePlan?: boolean; applyChanges?: boolean }, prior = false) => {
    const seen: string[] = [];
    const jobs: string[] = [];
    const reviews: { topics?: string; readingPlan?: string; updates: { jobId: string }[] } = { updates: prior ? [{ jobId: "old" }] : [] };
    let topics = 0;
    const result = await updateCourse(async (name, args) => {
      seen.push(name);
      const reply = (data: unknown) => ({ text: JSON.stringify(data) });
      switch (name) {
        case "get_course": return reply({ active: [], topics, reviews });
        case "scan_sources": return reply({ jobId: "scan" });
        case "propose_topics": return reply({ jobId: reviews.topics = "proposal" });
        case "approve_topics": topics++; delete reviews.topics; return reply({});
        case "estimate_cost": return reply({ files: ["f"] });
        case "process_files": return reply({ jobId: reviews.readingPlan = "plan" });
        case "review_reading_plan": delete reviews.readingPlan; return reply({ jobId: "write" });
        case "get_job_status":
          if (args.view === "result") return reply({ found: true, files: ["f"] });
          if (args.jobId === "pages") reviews.updates.push({ jobId: "pages" });
          return reply({ status: "done", collecting: false, active: args.jobId === "write" ? [{ jobId: "pages", parentJobId: "write" }] : [] });
        case "preview_changes": return reply({ signature: "exact" });
        case "apply_changes":
          expect(args).toMatchObject({ jobId: "pages", signature: "exact", decision: "apply" });
          return reply({});
        case "verify_results": return reply({ weeks: [1] });
        default: throw new Error(name);
      }
    }, { courseId, ...opts }, id => jobs.push(id));
    return { state: result.state, seen, jobs };
  };
  const all = { approveTopics: true, approvePlan: true, applyChanges: true };
  expect((await run({})).state).toBe("review_topics");
  expect((await run({ approveTopics: true })).state).toBe("review_reading_plan");
  expect((await run({ ...all, applyChanges: false })).state).toBe("review_changes");
  expect((await run(all, true)).seen).toEqual(["get_course", "verify_results"]);
  const done = await run(all);
  expect(done.jobs).toEqual(["scan", "proposal", "plan", "write", "pages"]);
  expect(done.seen.slice(-3)).toEqual(["preview_changes", "apply_changes", "verify_results"]);
});
