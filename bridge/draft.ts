// Preview only. Keep complete blocks from a streaming JSON answer, never invent
// a value or send this provisional structure to the verifier or cache.
export function draftBlocks(text: string): Record<string, unknown> | undefined {
  const s = text.trimStart().replace(/^```(?:json)?\s*/i, "");
  if (!s.startsWith("{") || s.length > 1_000_000) return;
  const stack: string[] = [];
  let string = false,
    end = 0,
    suffix = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (string && c === "\\") {
      i++;
      continue;
    }
    if (c === '"') {
      string = !string;
      continue;
    }
    if (string) continue;
    if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    if (stack.length > 32) return;
    if (c !== "}" && c !== "]") continue;
    if (stack.pop() !== c) return;
    end = i + 1;
    suffix = [...stack].reverse().join("");
    if (!stack.length) break;
  }
  if (!end) return;
  try {
    return JSON.parse(s.slice(0, end) + suffix);
  } catch {
    return;
  }
}
