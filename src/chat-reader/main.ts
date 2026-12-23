import { nativeChatRenderer } from "../lib/markdown";
import { enhanceReply } from "../lib/chat-prose";
import "../lib/chat-prose.css";

const root = document.querySelector("article")!;
const render = nativeChatRenderer();
const host = (window as Window & { webkit?: { messageHandlers: { answer: { postMessage(value: unknown): void } } } }).webkit?.messageHandlers.answer;
let cleanup: (() => void) | undefined;

// Measure only the article. The viewport has the last height set by SwiftUI,
// so using document.scrollHeight would prevent shrinking after a resize.
new ResizeObserver(() => host?.postMessage({ height: Math.ceil(root.getBoundingClientRect().height) })).observe(root);

function updateAnswer(text: string, size: number, dark: boolean, streaming: boolean) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  root.toggleAttribute("data-streaming", streaming);
  root.style.fontSize = size + "px";
  const html = render(text, streaming);
  cleanup?.();
  root.innerHTML = html;
  cleanup = streaming ? undefined : enhanceReply(root, async copy => host?.postMessage({ copy }));
}
Object.assign(window, { updateAnswer });
