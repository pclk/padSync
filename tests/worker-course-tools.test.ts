import { expect, it, vi } from "vitest";
import { testRoom } from "./helpers/room";
import { bridgeToken, call } from "./helpers/room-api";

async function setup() {
  const t = testRoom();
  const { token: bearer, id } = await bridgeToken(t);
  const path = "/api/tokens/" + id + "/courses";
  const grant = (access: string) => call(t, "PUT", path, { access });
  const tool = (name: string, args: unknown = {}) => call(t, "POST", "/api/bridge/courses", { target: "mac", name, args }, { bearer });
  const waiting = async (target: string) => (await call(t, "GET", "/api/jobs/course-requests?selection=1&target=" + target)).body.tools ?? [];
  const claim = async () => {
    const key = await vi.waitFor(async () => {
      const ids = await waiting("mac");
      expect(ids).toHaveLength(1);
      return "/api/course-tools/" + ids[0];
    });
    expect(await waiting("browser")).toEqual([]);
    expect((await call(t, "POST", key + "/claim", { target: "browser" })).status).toBe(409);
    const { body } = await call(t, "POST", key + "/claim", { target: "mac" });
    expect((await call(t, "POST", key + "/claim", { target: "mac" })).status).toBe(409);
    return { body, key };
  };
  return { t, bearer, path, grant, tool, waiting, claim };
}

it("requires the account to enable each bridge, enforces the schema and allows only one matching desktop to answer", async () => {
  const { t, bearer, path, grant, tool, waiting, claim } = await setup();
  expect((await call(t, "GET", "/api/bridge/courses", undefined, { bearer })).body.access).toBe("off");
  expect((await call(t, "PUT", path, { access: "full" }, { bearer })).status).not.toBe(200);
  expect((await tool("list_courses")).status).toBe(409);
  expect((await grant("read")).status).toBe(200);
  expect((await tool("scan_sources", { courseId: "abc" })).status).toBe(409);
  expect((await tool("get_course", { courseId: "abc", op: "remove" })).status).toBe(409);
  expect(await waiting("mac")).toEqual([]);
  const result = tool("list_courses");
  const { body, key } = await claim();
  expect(body.call).toEqual({ name: "list_courses", args: {} });
  expect(await waiting("mac")).toEqual([]);
  const reply = (claim: string) => call(t, "POST", key + "/reply", { claim, result: ["CS"] });
  expect((await reply(crypto.randomUUID())).status).toBe(409);
  expect((await reply(body.claim)).status).toBe(200);
  expect((await result).body).toEqual({ result: ["CS"] });
  expect((await reply(body.claim)).status).toBe(409);
});

it("withdraws in-flight permissions when access changes", async () => {
  const { t, grant, tool, claim } = await setup();
  await grant("run");
  expect((await tool("approve_topics", { courseId: "abc", jobId: "j", decision: "approve" })).status).toBe(409);
  const result = tool("scan_sources", { courseId: "abc" });
  const { body, key } = await claim();
  await grant("read");
  expect((await result).body.error).toContain("reduced");
  expect((await call(t, "POST", key + "/reply", { claim: body.claim, result: {} })).status).toBe(409);
});

it("keeps a course lead's bridge free to service its own scan without claiming an earlier question", async () => {
  const { t, bearer } = await setup();
  const job = { notebookId: "folder1", agent: "claude", question: "Explain" };
  const question = await call(t, "POST", "/api/jobs", job);
  const scan = await call(t, "POST", "/api/jobs", { ...job, kind: "sources", question: JSON.stringify({ course: "CS1" }) });
  const claim = async (courseOnly: boolean) => (await call(t, "POST", "/api/bridge/claim", {
    courseOnly, agents: ["claude"], features: ["chat","sources","pipeline"],
  }, { bearer })).body.job;
  expect((await claim(true)).id).toBe(scan.body.job.id);
  expect(await claim(true)).toBeNull();
  expect((await claim(false)).id).toBe(question.body.job.id);
});
