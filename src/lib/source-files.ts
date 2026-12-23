import type { BundleFile } from "./context";
import type { LecternHost } from "./lectern";
import type { SourceEntity } from "./types";

// The Mac app publishes each small PDF under its scanned fingerprint. Other files
// and PDFs awaiting upload use the bridge with the same ticket as the lectures.
export function sourcePdfId(source: SourceEntity): string | undefined {
  const { path, state, size, fingerprint } = source.data;
  return !source.deleted && state !== "deleted" && /\.pdf$/i.test(path) && size >= 5 && size < 50_000_000 && /^[a-f0-9]{64}$/.test(fingerprint)
    ? `source-${fingerprint}` : undefined;
}

export type PreviewKind = "pdf" | "image" | "video" | "audio" | "markdown" | "text" | "none";

const KINDS: [RegExp, PreviewKind][] = [
  [/\.pdf$/i, "pdf"],
  [/\.(png|jpe?g|gif|webp)$/i, "image"],
  [/\.(mp4|m4v|mov|webm)$/i, "video"],
  [/\.(mp3|m4a|wav)$/i, "audio"],
  [/\.md$/i, "markdown"],
  [/\.(txt|csv|json|tex|py|java|c|cpp|h|js|ts|ipynb|html?|svg|xml|ya?ml|r|m|sql)$/i, "text"],
];

/** How a file is shown: by its name. */
export const previewKind = (name: string): PreviewKind => KINDS.find(([re]) => re.test(name))?.[1] ?? "none";

/** The file's address on the Mac's bridge, ticket included (a video can't send headers). */
export function sourceFileUrl(host: LecternHost, course: string, path: string) {
  const enc = encodeURIComponent;
  return `${host.url}/files/${enc(course)}/${path.split("/").map(enc).join("/")}?k=${enc(host.ticket)}`;
}

/** What the chat sends from the Sources page: the course's files, and the one on screen. */
export interface SourcesContext {
  course: string;
  sources: SourceEntity[];
  file: SourceEntity | null;
  /** The file's text the preview can give: a page and its neighbours of a PDF, or a text file. */
  text?: { label: string; body: string } | null;
}

/** Text that fits the chat's bundle with room to spare. */
export const SOURCE_TEXT_CHARS = 120_000;

export function sourcesBundle(c: SourcesContext): BundleFile[] {
  const live = c.sources.filter((s) => !s.deleted);
  const list = [
    `# ${c.course}: course sources`,
    "",
    "The files in the course's folder on the Mac, as the last Update sources found them.",
    "",
    "| File | Class | State | Size |",
    "| --- | --- | --- | --- |",
    ...live.map((s) => `| ${s.data.path.replace(/\|/g, "\\|")} | ${s.data.class} | ${s.data.state} | ${Math.max(1, Math.round(s.data.size / 1e3))} KB |`),
  ].join("\n");
  const files: BundleFile[] = [{ path: "sources.md", mime: "text/markdown", text: list }];
  if (c.file) {
    const head = [`# On screen: ${c.file.data.path}`, "", `Class: ${c.file.data.class} · state: ${c.file.data.state}${c.file.data.state === "failed" && c.file.data.error ? ` (${c.file.data.error})` : ""}`];
    const body = c.text ? [``, `## ${c.text.label}`, ``, c.text.body.slice(0, SOURCE_TEXT_CHARS)] : [``, `(Its text isn't included: only PDFs and text files can be read here.)`];
    files.push({ path: "file.md", mime: "text/markdown", text: [...head, ...body].join("\n") });
  }
  return files;
}

/**
 * A path written in a course file (a Markdown picture or link) as a path in the course folder:
 * relative to the file's own folder, or to the course folder with a leading "/". Null when it
 * would leave the course folder.
 */
export function resolveCoursePath(from: string, ref: string): string | null {
  let r = ref.split(/[?#]/)[0];
  try {
    r = decodeURIComponent(r);
  } catch {}
  if (!r) return null;
  const parts = r.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const seg of r.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg !== "..") parts.push(seg);
    else if (!parts.pop()) return null;
  }
  return parts.join("/") || null;
}
