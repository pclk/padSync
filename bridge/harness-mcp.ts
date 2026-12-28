// The MCP server a lead model's CLI starts (docs/developer/09-chat-and-voice.md): it lists the harness tools and passes
// each call to the bridge over localhost (bridge/harness.ts), which runs it for that lead's job.
// Newline-delimited JSON-RPC over stdio, as Claude Code, Codex and Antigravity speak it.
//
//   PADSYNC_HARNESS_URL    http://127.0.0.1:<port>/call
//   PADSYNC_HARNESS_TOKEN  this run's token; it stops working when the lead's turn ends

import { serveMcp } from "./mcp-stdio.ts";
import { HARNESS_TOOLS, STUDY_TOOLS, MAX_WAIT_SEC } from "./harness-tools.ts";

const enabled = process.env.PADSYNC_STUDY_TOOLS?.split(",") ?? [];
const level = enabled.find(t => t.startsWith("courses:"))?.slice(8);
const tools = level === "read" || level === "run" || level === "full"
  ? (await import("./course-tools.ts")).courseTools(level)
  : [...HARNESS_TOOLS, ...STUDY_TOOLS.filter(t => enabled.includes(t.name))];
const url = process.env.PADSYNC_HARNESS_URL ?? "";
const token = process.env.PADSYNC_HARNESS_TOKEN ?? "";

async function call(name: string, args: unknown): Promise<{ text: string; isError?: boolean; images?: { mime: string; base64: string }[] }> {
  if (!url || !token) return { text: "padSync's harness isn't reachable from here.", isError: true };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ tool: name, args: args ?? {} }),
      signal: AbortSignal.timeout((MAX_WAIT_SEC + 40) * 1000),
    });
    const data = (await res.json().catch(() => ({}))) as { text?: string; isError?: boolean; error?: string; images?: { mime: string; base64: string }[] };
    if (!res.ok) return { text: data.error ?? `padSync refused the call (HTTP ${res.status})`, isError: true };
    const images = (data.images ?? []).filter((i) => i && (i.mime === "image/png" || i.mime === "image/jpeg") && typeof i.base64 === "string").slice(0, 2);
    return { text: data.text ?? "", ...(data.isError ? { isError: true } : {}), ...(images.length ? { images } : {}) };
  } catch (e) {
    return { text: `padSync's harness didn't answer: ${(e as Error).message}`, isError: true };
  }
}

serveMcp(tools, call);
