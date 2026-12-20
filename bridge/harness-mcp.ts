// The MCP server a lead model's CLI starts (docs/developer/09-chat-and-voice.md): it lists the harness tools and passes
// each call to the bridge over localhost (bridge/harness.ts), which runs it for that lead's job.
// Newline-delimited JSON-RPC over stdio, as Claude Code, Codex and Antigravity speak it.
//
//   PADSYNC_HARNESS_URL    http://127.0.0.1:<port>/call
//   PADSYNC_HARNESS_TOKEN  this run's token; it stops working when the lead's turn ends

import { HARNESS_SERVER, HARNESS_TOOLS, STUDY_TOOLS, MAX_WAIT_SEC, sortedTools } from "./harness-tools.ts";

const enabled = process.env.PADSYNC_STUDY_TOOLS?.split(",") ?? [];
const tools = [...HARNESS_TOOLS, ...STUDY_TOOLS.filter(t => enabled.includes(t.name))];
const url = process.env.PADSYNC_HARNESS_URL ?? "";
const token = process.env.PADSYNC_HARNESS_TOKEN ?? "";

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reply = (id: Msg["id"], result: unknown) => send({ jsonrpc: "2.0", id, result });
const fail = (id: Msg["id"], code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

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
    const images = (data.images ?? []).filter((i) => i && i.mime === "image/png" && typeof i.base64 === "string").slice(0, 2);
    return { text: data.text ?? "", ...(data.isError ? { isError: true } : {}), ...(images.length ? { images } : {}) };
  } catch (e) {
    return { text: `padSync's harness didn't answer: ${(e as Error).message}`, isError: true };
  }
}

async function handle(m: Msg) {
  const isRequest = m.id !== undefined && m.id !== null;
  switch (m.method) {
    case "initialize":
      return reply(m.id, {
        protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: HARNESS_SERVER, version: "1" },
      });
    case "ping":
      return reply(m.id, {});
    case "tools/list":
      return reply(m.id, { tools: sortedTools(tools) });
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      if (!tools.some((t) => t.name === name)) return fail(m.id, -32602, `no tool ${name}`);
      const r = await call(name, m.params?.arguments);
      // Pictures (a page, a finished figure) go as MCP image content, for the model to look at.
      return reply(m.id, { content: [{ type: "text", text: r.text }, ...(r.images ?? []).map((i) => ({ type: "image", data: i.base64, mimeType: i.mime }))], ...(r.isError ? { isError: true } : {}) });
    }
    default:
      // Notifications (initialized, cancelled) need no answer.
      if (isRequest) fail(m.id, -32601, `method not found: ${m.method}`);
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let m: Msg;
    try {
      m = JSON.parse(line);
    } catch {
      fail(null, -32700, "parse error");
      continue;
    }
    // Calls run side by side: a long wait mustn't hold up a spawn.
    void handle(m).catch((e: Error) => m.id != null && fail(m.id, -32603, e.message));
  }
});
process.stdin.on("end", () => process.exit(0));
