import type { NotebookEntity } from "./types";

// The classic novels the Books shelf offers (public/books, made by scripts/build-classics.mjs). They
// are ordinary EPUBs: adding one imports it like a file of your own. The Mac and iPad apps carry the
// same folder.

export interface Classic { id: string; title: string; author: string; year: number }

export const classicCover = (c: Classic) => `/books/${c.id}.jpg`;

export async function listClassics(signal?: AbortSignal): Promise<Classic[]> {
  const res = await fetch("/books/classics.json", { signal });
  return res.ok ? ((await res.json()) as Classic[]) : [];
}

/** The book itself, as the file an import takes. */
export async function classicFile(c: Classic): Promise<File> {
  const res = await fetch(`/books/${c.id}.epub`);
  if (!res.ok) throw new Error(`Couldn't download “${c.title}”. Check your connection and try again.`);
  return new File([await res.blob()], `${c.title}.epub`, { type: "application/epub+zip" });
}

/** Those not on the shelf already. */
export function classicsToAdd(all: Classic[], books: NotebookEntity[]): Classic[] {
  const have = new Set(books.map((b) => b.data.title.trim().toLowerCase()));
  return all.filter((c) => !have.has(c.title.toLowerCase()));
}
