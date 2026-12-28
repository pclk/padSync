// Newline-delimited JSON-RPC for both the per-turn and standalone servers.
import { HARNESS_SERVER, sortedTools, type ToolDef } from "./harness-tools.ts";
import type { ToolResult } from "./harness.ts";

export function serveMcp(tools: ToolDef[], call: (name: string, args: unknown) => Promise<ToolResult>, instructions?: string) {
  type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

  const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const reply = (id: Msg["id"], result: unknown) => send({ jsonrpc: "2.0", id, result });
  const fail = (id: Msg["id"], code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function handle(m: Msg) {
    const isRequest = m.id !== undefined && m.id !== null;
    switch (m.method) {
      case "initialize":
        return reply(m.id, {
          protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: HARNESS_SERVER, version: "1" },
          ...(instructions ? { instructions } : {}),
        });
      case "ping":
        return reply(m.id, {});
      case "tools/list":
        return reply(m.id, { tools: sortedTools(tools) });
      case "tools/call": {
        const name = String(m.params?.name ?? "");
        if (!tools.some((t) => t.name === name)) return fail(m.id, -32602, `no tool ${name}`);
        const r = await call(name, m.params?.arguments ?? {});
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
      if (!m || typeof m !== "object" || !m.method) {
        fail(null, -32600, "invalid request");
        continue;
      }
      // Calls run side by side: a long wait mustn't hold up a spawn.
      void handle(m).catch((e: Error) => m.id != null && fail(m.id, -32603, e.message));
    }
  });

}
