import chat from "@/notebook/Notebook.xcassets/NotebookChat.imageset/Chat.svg";
import check from "@/notebook/Notebook.xcassets/NotebookCheck.imageset/Check.svg";
import eraser from "@/notebook/Notebook.xcassets/NotebookEraser.imageset/Eraser.svg";
import explain from "@/notebook/Notebook.xcassets/NotebookExplain.imageset/Explain.svg";
import follow from "@/notebook/Notebook.xcassets/NotebookFollow.imageset/Follow.svg";
import highlighter from "@/notebook/Notebook.xcassets/NotebookHighlighter.imageset/Highlighter.svg";
import lasso from "@/notebook/Notebook.xcassets/NotebookLasso.imageset/Lasso.svg";
import pages from "@/notebook/Notebook.xcassets/NotebookPages.imageset/Pages.svg";
import pen from "@/notebook/Notebook.xcassets/NotebookPen.imageset/Pen.svg";
import back from "@/notebook/Notebook.xcassets/NotebookReturn.imageset/Return.svg";
import text from "@/notebook/Notebook.xcassets/NotebookText.imageset/Text.svg";

// Use the same alpha masks as Apple's template images, including their translucent ink.
const glyphs = { chat, check, eraser, explain, follow, highlighter, lasso, pages, pen, back, text };

export function NotebookGlyph({ name, className = "" }: { name: keyof typeof glyphs; className?: string }) {
  const mask = `url("${glyphs[name]}") center / contain no-repeat`;
  return <span aria-hidden className={`inline-block size-[1em] shrink-0 bg-current ${className}`} style={{ WebkitMask: mask, mask }} />;
}
