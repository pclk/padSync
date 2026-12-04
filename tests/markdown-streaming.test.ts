import { describe, expect, it } from "vitest";
import { chatCached, renderChatMarkdown, renderMarkdown } from "@/lib/markdown";

// PS-085: an answer still being written renders block by block (finished blocks once), exactly as
// the whole text would, and never fills the cache of finished documents.

const REPLY = [
  "# Solving the recurrence",
  "",
  "We want $T(n) = 2T(n/2) + n$ for $n \\ge 1$. By the master theorem:",
  "",
  "$$",
  "T(n) = \\Theta(n \\log n)",
  "$$",
  "",
  ":::tip",
  "Check the base case $T(1) = 1$ before unrolling.",
  ":::",
  "",
  "1. Unroll once: $T(n) = 4T(n/4) + 2n$.",
  "2. After $k$ steps: $T(n) = 2^k T(n/2^k) + kn$.",
  "3. Stop at $k = \\log_2 n$.",
  "",
  "| step | cost |",
  "|---|---|",
  "| $k$ | $kn$ |",
  "",
  "```python",
  "def T(n):",
  "    return 1 if n <= 1 else 2 * T(n // 2) + n",
  "```",
  "",
  "```interactive Recursion tree",
  "<canvas id=c width=200 height=120></canvas>",
  "<script>document.getElementById('c').getContext('2d').fillRect(10, 10, 50, 20);</script>",
  "```",
  "",
  "\\[",
  "\\sum_{i=0}^{\\log n} n = n(\\log n + 1)",
  "\\]",
  "",
  "So the answer is $\\Theta(n \\log n)$, as **expected**. ".repeat(30),
].join("\n");

const prefixes = (text: string, steps: number) => Array.from({ length: steps }, (_, i) => Array.from(text).slice(0, Math.ceil(((i + 1) * Array.from(text).length) / steps)).join(""));

describe("streaming chat markdown", () => {
  it("renders every prefix of a long answer exactly as a one-shot render would", () => {
    expect(REPLY.length).toBeGreaterThan(1900);
    for (const prefix of prefixes(REPLY, 250)) expect(renderChatMarkdown(prefix, { streaming: true })).toBe(renderChatMarkdown(prefix));
  });

  it.each([
    ["an unclosed $$", "Intro\n\n$$\nx^2 +"],
    ["an unclosed interactive block", "Here:\n\n```interactive Demo\n<p>hi</p>\n"],
    ["an unclosed callout", "Start\n\n:::warn\nCareful with signs\n\nmore"],
    ["reference links", "See [the docs][1] and [this][a].\n\n[1]: https://example.com\n[a]: https://example.org"],
    ["a growing list", "- one\n- two\n\n  continued\n- thr"],
  ])("matches one-shot rendering with %s", (_name, text) => {
    for (const prefix of prefixes(text, Math.min(40, text.length))) expect(renderChatMarkdown(prefix, { streaming: true })).toBe(renderChatMarkdown(prefix));
  });

  it("streams thinking the same way", () => {
    const thinking = "Let me check the base case.\n\n$$T(1)=1$$\n\nThen unroll: **twice**.";
    for (const prefix of prefixes(thinking, 30)) expect(renderMarkdown(prefix, { streaming: true })).toBe(renderMarkdown(prefix));
  });

  it("leaves finished turns in the cache however long an answer streams", () => {
    const finished = Array.from({ length: 50 }, (_, i) => `Finished answer ${i} with $x_${i}$.`);
    for (const f of finished) renderChatMarkdown(f);
    const long = "Word ".repeat(700);
    for (const prefix of prefixes(long, 600)) renderChatMarkdown(prefix, { streaming: true });
    expect(finished.every(chatCached)).toBe(true);
  });

  it("forgets the least recently used finished document, not all of them", () => {
    const keep = "A finished turn read again and again.";
    renderChatMarkdown(keep);
    for (let i = 0; i < 700; i++) {
      renderChatMarkdown(`Other finished turn ${i}`);
      if (i % 100 === 0) renderChatMarkdown(keep);
    }
    // Used within the last 500: still there. The oldest others went one at a time.
    expect(chatCached(keep)).toBe(true);
    expect(chatCached("Other finished turn 699")).toBe(true);
    expect(chatCached("Other finished turn 0")).toBe(false);
  });

  it("does much less work than rendering every prefix whole", () => {
    const steps = prefixes(REPLY.replace(/expected/g, "expected!"), 250);
    const time = (f: () => void) => {
      const t = performance.now();
      f();
      return performance.now() - t;
    };
    // Uncached whole renders: each prefix is new text.
    const whole = time(() => steps.forEach((p, i) => renderChatMarkdown(`${p}\n\n<!-- ${i} -->`)));
    const streaming = time(() => steps.forEach((p) => renderChatMarkdown(`${p}`, { streaming: true })));
    console.log(`250 increments of a ${REPLY.length}-character reply: whole ${whole.toFixed(1)} ms, streaming ${streaming.toFixed(1)} ms`);
    expect(streaming).toBeLessThan(whole);
  });
});
