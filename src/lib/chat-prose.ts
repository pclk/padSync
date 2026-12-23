// The native reader and React attach the same controls after rendering. Keep
// buttons out of the selection, KaTeX's MathML, and horizontally scrolling text.
export function enhanceReply(root: HTMLElement, copy: (text: string) => Promise<void>) {
  const buttons: HTMLButtonElement[] = [];
  const widths = new WeakMap<Element, number>();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
    for (const { target } of entries) {
      const panel = target.parentElement!;
      // Fit a nearly complete row without sacrificing legibility. For longer
      // derivations keep the chosen reading size and expose both ends by scrolling.
      const equation = target.querySelector<HTMLElement>(".katex-display");
      if (equation && target.clientWidth && widths.get(target) !== target.clientWidth) {
        widths.set(target, target.clientWidth);
        equation.style.fontSize = "";
        const scale = (target.clientWidth - 2) / equation.getBoundingClientRect().width;
        if (scale >= .85 && scale < 1) equation.style.fontSize = scale + "em";
      }
      const wide = target.scrollWidth > target.clientWidth + 1;
      panel.classList.toggle("chat-wide", wide);
      if (wide) target.setAttribute("tabindex", "0");
      else target.removeAttribute("tabindex");
    }
  });
  for (const block of root.querySelectorAll<HTMLElement>(".math-block, pre")) {
    const formula = block.querySelector<HTMLElement>(".chat-formula");
    if (formula) observer?.observe(formula);
    const source = block.querySelector(formula ? 'annotation[encoding="application/x-tex"]' : "code")?.textContent;
    if (!source) continue;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-code-copy";
    const label = formula ? "Copy TeX" : "Copy";
    b.textContent = label;
    b.setAttribute("aria-label", formula ? "Copy LaTeX" : "Copy code");
    b.onclick = async () => {
      try {
        await copy(source);
        b.textContent = "Copied";
      } catch {
        b.textContent = "Copy failed";
      }
      setTimeout(() => (b.textContent = label), 1500);
    };
    block.append(b);
    buttons.push(b);
  }
  return () => {
    observer?.disconnect();
    buttons.forEach(b => b.remove());
  };
}
