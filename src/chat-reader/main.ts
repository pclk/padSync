import { nativeChatRenderer } from "../lib/markdown";
import { enhanceReply, fitFormulas } from "../lib/chat-prose";
import "../lib/chat-prose.css";

const root = document.querySelector("article")!;
const render = nativeChatRenderer();
const host = (window as Window & { webkit?: { messageHandlers: { answer: { postMessage(value: unknown): void } } } }).webkit?.messageHandlers.answer;
let cleanup: (() => void) | undefined;

// Measure only the article. The viewport has the last height set by SwiftUI,
// so using document.scrollHeight would prevent shrinking after a resize.
const heightOf = (node: Element) => Math.ceil(node.getBoundingClientRect().height);
// The width says which layout it's for: a page is typeset once before it has its own.
new ResizeObserver(() => {
  if (!root.hasAttribute("data-streaming")) fitFormulas(root);
  host?.postMessage({ height: heightOf(root), width: innerWidth });
}).observe(root);

// Asked for outright: hidden text doesn't load a font, so `fonts.ready` can come before there is one to wait
// for. A formula fitted in another font would keep that size.
const fonts = Promise.allSettled([...document.fonts].map(font => font.load()));

function updateAnswer(text: string, size: number, dark: boolean, streaming: boolean) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  root.toggleAttribute("data-streaming", streaming);
  root.style.fontSize = size + "px";
  const html = render(text, streaming);
  cleanup?.();
  root.innerHTML = html;
  cleanup = streaming ? undefined : enhanceReply(root, async copy => host?.postMessage({ copy }));
  if (!streaming) void fonts.then(() => fitFormulas(root, true));
}

/** The heights these answers will have, without showing them: the Mac lays out a whole conversation first. */
async function measureAnswers(answers: { text: string; size: number; width: number; streaming: boolean }[]) {
  await fonts;
  const nodes = answers.map(({ text, size, width, streaming }) => {
    const node = root.cloneNode(false) as HTMLElement;
    node.style.cssText = `position:absolute;visibility:hidden;width:${width}px;font-size:${size}px`;
    node.toggleAttribute("data-streaming", streaming);
    node.innerHTML = render(text, streaming);
    document.body.append(node);
    return node;
  });
  const heights = nodes.map((node, i) => {
    if (!answers[i].streaming) fitFormulas(node);
    return heightOf(node);
  });
  nodes.forEach(node => node.remove());
  return heights;
}
Object.assign(window, { updateAnswer, measureAnswers });
