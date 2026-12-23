// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { nativeChatRenderer, renderChatMarkdown } from "@/lib/markdown";

const augmented = String.raw`\left[\begin{array}{cc|c}1&2&\red{5}\\3&7&17\end{array}\right]
\xrightarrow{R_2-3R_1\to R_2}
\left[\begin{array}{cc|c}1&2&5\\0&1&\green{2}\end{array}\right]`;
const examples = [
  [String.raw`:::key **Eliminate** $x$
$$${augmented}$$
1. Now **$y=2$**.
2. Use $x=5-2y$.
:::`, 4],
  [String.raw`\[\begin{aligned}x&=5-2(2)\\[4pt]&=\boxed{1}\end{aligned}\] Then \(y=2\).`, 2],
  [String.raw`A determinant \[\begin{vmatrix}a&b\\c&d\end{vmatrix}\] ends here.`, 1],
  [String.raw`\begin{align*}u &= \frac{v}{\norm{v}} \\ P &= uu^\top\end{align*}`, 1],
  [String.raw`> $\rank(A)$ and $\nullity(A)$ in $\RR^n$ for $A=\diag(1,2)$`, 4],
  ["```math\n" + augmented + "\n```", 1],
  ["~~~latex\n$$x^2$$\n~~~", 1],
  [String.raw`\begin{cases}x&x>0\\0&x\le0\end{cases}`, 1],
] as const;

describe("chat math on the web and in the bundled reader", () => {
  const native = nativeChatRenderer();
  it.each(examples)("typesets %s", (src, count) => {
    const html = renderChatMarkdown(src);
    expect(native(src, false)).toBe(html);
    expect(native(src, true)).toBe(html);
    expect(html).not.toMatch(/katex-error|#cc0000/);
    document.body.innerHTML = html;
    expect(document.querySelectorAll(".katex")).toHaveLength(count);
    expect(document.querySelectorAll("annotation")).toHaveLength(count);
    expect(document.body.textContent).not.toContain("**");
  });

  it("consumes single dollars around a multiline matrix without stray punctuation", () => {
    const src = String.raw`$\begin{pmatrix}
1 & 2 \\
3 & 4
\end{pmatrix}$`;
    document.body.innerHTML = native(src, false);
    expect(document.querySelectorAll(".katex")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("$");
  });

  it("preserves unclosed displays as escaped source and replaces them when complete", () => {
    const start = "$$" + augmented;
    const pending = native(start, true);
    expect(pending).toContain("chat-unfinished");
    expect(pending).toBe(renderChatMarkdown(start));
    expect(native("$$<script>bad()</script>", true)).not.toContain("<script>");
    expect(native(start + "$$", true)).not.toContain("chat-unfinished");
    expect(native(start + "$$", true)).toContain("katex-display");
  });

  it("keeps vertical bars in their GFM cells and preserves the following paragraph", () => {
    const src = String.raw`| Quantity | Value |
|---|---:|
| $|A|$ | $-2$ |
| $\|x\|$ | $5$ |
| \(\begin{array}{c|c}2&3\end{array}\) | answer |

Still here.`;
    document.body.innerHTML = renderChatMarkdown(src);
    expect(document.querySelectorAll("tr")).toHaveLength(4);
    expect(document.querySelectorAll("td .katex")).toHaveLength(5);
    expect(document.querySelector("td:last-child")?.textContent).toContain("-2");
    expect(document.querySelector("tr:last-child td:last-child")?.textContent).toBe("answer");
    expect(document.querySelector("p")?.textContent).toBe("Still here.");
    expect(document.querySelector(".katex-error")).toBeNull();
  });

  it("keeps currency, escaped dollars and code literal", () => {
    const html = renderChatMarkdown("Pay $10 or $20. \\$30. `$x$`\n\n```python\nprint('$y$')\n```");
    expect(html).not.toContain("katex");
    expect(html).toContain("Pay $10 or $20. $30.");
    expect(html).toContain("<code>$x$</code>");
  });

  it("never lets math or Markdown run code, and routes citations only in the native reader", () => {
    const src = "[p. 4](padsync-cite:c1) [bad](javascript:alert(1))\n\n<script>unsafe()</script>\n\n$\\htmlClass{evil}{x}$";
    const html = native(src, false);
    expect(html).toContain('href="padsync-cite:c1"');
    expect(html).not.toMatch(/<script|href="javascript:|class="enclosing evil"/);
    expect(renderChatMarkdown(src)).not.toContain("padsync-cite:");
    expect(native("```interactive\n<script>unsafe()</script>\n```", false)).not.toMatch(/<iframe|<script/);
  });
});
