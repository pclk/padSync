import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolResult } from "./harness.ts";

export async function studyPython(code: string, uv: string, signal: AbortSignal): Promise<ToolResult> {
  if (process.platform !== "darwin" || !code.trim() || code.length > 16000) return { isError: true, text: "Requires macOS and 1–16000 characters of Python." };
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "padsync-study-"));
  try {
    const script = fileURLToPath(new URL("./study-python.py", import.meta.url));
    const args = ["run", "--no-project", "--quiet", "--python", "3.12", "--with", "matplotlib==3.10.6", "--with", "sympy==1.14.0", "python", "-I", script];
    const result = await new Promise<ToolResult>((resolve) => {
      const child = spawn(uv, args, { cwd, detached: true, env: { HOME: process.env.HOME, PATH: process.env.PATH } });
      let output = "";
      const stop = () => {
        if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* exited */ } }
      };
      const timer = setTimeout(stop, 45000);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      const collect = (chunk: string) => {
        if (output.length < 64000) output += chunk;
        else stop();
      };
      child.stdout.setEncoding("utf8").on("data", collect);
      child.stderr.setEncoding("utf8").on("data", collect);
      child.on("error", () => { output = "Python launcher unavailable."; });
      child.on("close", (status) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        resolve({ text: output.slice(0, 12000) || (status === 0 ? "OK" : "Sandbox failed or timed out."), ...(status === 0 ? {} : { isError: true }) });
      });
      child.stdin?.on("error", () => {}).end(code);
    });
    if (result.isError) return result;
    const f = await open(join(cwd, "plot.png"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (f) try {
      const st = await f.stat();
      if (st.isFile() && st.size <= 500000) {
        const png = await f.readFile();
        if (png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") result.images = [{ mime: "image/png", base64: png.toString("base64") }];
      }
    } finally { await f.close(); }
    return result;
  } finally { await rm(cwd, { recursive: true, force: true }); }
}
