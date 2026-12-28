// Standalone MCP over stdio, or a single JSON command for shell automation.
// Neither mode passes a credential to the model, or writes logs to MCP stdout.
import { parseArgs } from "node:util";
import { BridgeApi, loadConfig } from "./lib.ts";
import { courseGuide, restrictedAccess, runCourseTool } from "./course-client.ts";
import { courseTools } from "./course-tools.ts";
import { serveMcp } from "./mcp-stdio.ts";

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    update: { type: "string" }, "approve-topics": { type: "boolean" }, "approve-plan": { type: "boolean" },
    "apply-changes": { type: "boolean" }, "import-dir": { type: "string" },
    browser: { type: "boolean" }, "read-only": { type: "boolean" }, tools: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("node bridge/course-mcp.ts [--browser] [--read-only] [--import-dir DIR] [--tools | TOOL 'JSON']\n       node bridge/course-mcp.ts --update COURSE_ID [--approve-topics] [--approve-plan] [--apply-changes]\nWithout a tool, serve MCP over stdio. Use --tools to list schemas.");
    return;
  }
  if (values.tools) {
    console.log(JSON.stringify(courseTools(values["read-only"] ? "read" : "full"), null, 2));
    return;
  }
  const cfg = await loadConfig();
  if (!cfg || cfg.sources === false) throw new Error("Set up padSync's Mac bridge and enable courses first.");
  const api = new BridgeApi(cfg);
  const target = values.browser ? "browser" : "mac";
  const access = restrictedAccess(await api.courseAccess(), values["read-only"] ? "read" : "full");
  const dir = values["import-dir"];
  const call = (name: string, args: unknown) => runCourseTool(api, cfg, target, access, name, args, undefined, dir ? { dir } : undefined);
  const approveTopics = values["approve-topics"], approvePlan = values["approve-plan"], applyChanges = values["apply-changes"];
  if (values.update !== undefined) {
    if (positionals.length || !values.update) throw new Error("Supply one course ID to --update.");
    if (access === "read" || ((approveTopics || approvePlan || applyChanges) && access !== "full"))
      throw new Error("Updates require Run access, and approvals require Full access.");
    const { updateCourse } = await import("./course-update.ts");
    const result = await updateCourse(call, { courseId: values.update, approveTopics, approvePlan, applyChanges },
      id => console.error("Following job " + id));
    console.log(JSON.stringify(result));
    return;
  }
  if (approveTopics || approvePlan || applyChanges) throw new Error("Approval flags require --update.");
  if (positionals.length) {
    if (positionals.length > 2) throw new Error("Supply one tool name and one JSON argument.");
    const r = await call(positionals[0], JSON.parse(positionals[1] ?? "{}"));
    if (r.isError) throw new Error(r.text);
    console.log(r.images ? JSON.stringify({ ...JSON.parse(r.text), images: r.images }) : r.text);
    return;
  }
  serveMcp(courseTools(access), call, courseGuide);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
