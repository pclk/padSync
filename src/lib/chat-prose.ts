const widths = new WeakMap<Element, number>();

/** Fit a nearly complete row without sacrificing legibility. For longer derivations keep the
 *  chosen reading size and expose both ends by scrolling. Changes the reply's height. */
function fitFormula(target: Element) {
  if (!target.clientWidth) return;
  const equation = target.querySelector<HTMLElement>(".katex-display");
  if (equation && widths.get(target) !== target.clientWidth) {
    widths.set(target, target.clientWidth);
    equation.style.fontSize = "";
    const scale = (target.clientWidth - 2) / equation.getBoundingClientRect().width;
    if (scale >= .85 && scale < 1) equation.style.fontSize = scale + "em";
  }
  const wide = target.scrollWidth > target.clientWidth + 1;
  target.parentElement!.classList.toggle("chat-wide", wide);
  if (wide) target.setAttribute("tabindex", "0");
  else target.removeAttribute("tabindex");
}

/** Every formula at once, for a caller about to read the reply's height. `again` when their fonts have arrived. */
export function fitFormulas(root: HTMLElement, again = false) {
  for (const formula of root.querySelectorAll(".math-block > .chat-formula")) {
    if (again) widths.delete(formula);
    fitFormula(formula);
  }
}

// The native reader and React attach the same controls after rendering. Keep
// buttons out of the selection, KaTeX's MathML, and horizontally scrolling text.
export function enhanceReply(root: HTMLElement, copy: (text: string) => Promise<void>) {
  const buttons: HTMLButtonElement[] = [];
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
    for (const { target } of entries) fitFormula(target);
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
