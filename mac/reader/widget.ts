import { widgetDocument, WIDGET_HEIGHT, WIDGET_MAX_HEIGHT, WIDGET_THEME } from "../../src/lib/widget";

// Only this bundled page talks to the Mac. The answer's HTML runs in an opaque-origin frame.
const frame = document.querySelector("iframe")!;
let source: string | undefined;
let theme: string;
function applyTheme() {
  frame.contentWindow?.postMessage({ type: WIDGET_THEME, theme }, "*");
}
frame.addEventListener("load", applyTheme);
window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.data?.type !== WIDGET_HEIGHT) return;
  const height = event.data.height;
  if (!Number.isFinite(height)) return;
  const host = window as typeof window & { webkit: { messageHandlers: { widget: { postMessage(height: number): void } } } };
  host.webkit.messageHandlers.widget.postMessage(Math.min(WIDGET_MAX_HEIGHT, Math.max(48, Math.ceil(height))));
});

export function render(html: string, dark: boolean) {
  theme = dark ? "dark" : "light";
  if (source !== html) {
    source = html;
    frame.srcdoc = widgetDocument(html);
  } else {
    applyTheme();
  }
}
