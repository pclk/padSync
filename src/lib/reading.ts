import type { ChatPrompt } from "./prompts";
import type { NotebookData, ReadingData, SectionData } from "./types";

// Reading companion: a book notebook (EPUB, or a PDF imported for reading) whose AI is set up for
// reading. Its prompts replace the study prompts, and whatever is sent stops at the furthest place
// read, with the AI asked not to reveal anything past it. See docs/developer/04-web-app.md.

/** What the AI is told about the book, carried in ContextOptions so the preview is the send. */
export interface ReadingContext {
  title: string;
  author?: string;
  /** Index of the furthest section read; nothing after it is sent. */
  reached: number;
  /** Sections in the book. */
  total: number;
  /** Where that is, for the AI: "Chapter 3 (part 2)" or "PDF page 41". */
  place: string;
}

/** The notebook's reading data when its AI is in reading mode, else null. */
export const companionOf = (nb: Pick<NotebookData, "reading"> | null | undefined): ReadingData | null => (nb?.reading?.companion ? nb.reading : null);

export function placeOf(d: Pick<SectionData, "chapter" | "part" | "pdf" | "title"> | undefined, index: number) {
  if (!d) return `section ${index + 1}`;
  if (d.chapter) return d.part ? `${d.chapter} (part ${d.part + 1})` : d.chapter;
  if (d.pdf) return `PDF page ${d.pdf.page}`;
  return d.title?.trim() || `section ${index + 1}`;
}

/**
 * The reading context for a message: the stored furthest place, moved on to `current` (the
 * section on screen) when that is further, since being there means having read up to it.
 */
export function readingContext(title: string, reading: ReadingData, sections: { data: SectionData }[], current: number): ReadingContext {
  const reached = Math.min(sections.length - 1, Math.max(reading.reached ?? 0, current, 0));
  return { title, ...(reading.author ? { author: reading.author } : {}), reached, total: sections.length, place: placeOf(sections[reached]?.data, reached) };
}

/** How long a page stays on screen before it counts as read. */
export const READ_DWELL_MS = 8000;

/** The furthest section to store after `index` came on screen, or null when it isn't further. */
export const advanceReached = (reading: ReadingData, index: number) => (index > (reading.reached ?? -1) ? index : null);

/** reading.md: how to help, and where the reader is. It goes into the prompt with the bundle. */
export function readingGuide(r: ReadingContext) {
  const book = `*${r.title.trim() || "this book"}*${r.author ? ` by ${r.author}` : ""}`;
  return [
    "# Reading companion",
    "",
    `I'm reading ${book} in padSync, a passage at a time, writing notes by hand in the margin beside the text. My handwriting is only in the section renders and the selection image.`,
    "I read to think more sharply and to talk about what I read: precise, vivid, natural modern English. Help me notice how the writing works, and how to say things well myself.",
    "",
    `## Where I am`,
    "",
    `Section ${r.reached + 1} of ${r.total}: ${r.place}. The text shared with you stops there.`,
    "",
    "## Spoilers",
    "",
    "I have not read past this point. Do not reveal, hint at or foreshadow anything that happens later in the book (plot turns, deaths, twists, who someone turns out to be, how it ends), even though you may know the book well. If I ask about something that comes later, say it's coming and leave it there. Background on the author, the period and the language is fine.",
    "",
    "## How to help",
    "",
    "- Talk like a well-read friend, not a lecturer: direct, warm, concise. Short answers unless I ask for depth.",
    "- Quote the text exactly when you point to it.",
    "- When something is well written, say what makes it work (word choice, rhythm, contrast, setup and payoff), not just that it is good.",
    "- When I ask how to say something today, give natural spoken English a sharp, articulate person would use, not textbook paraphrase.",
    "- Read my margin notes and take them seriously: answer the question I wrote, push back where I've misread.",
    "- When it fits, end with one question that keeps the conversation going.",
    "",
  ].join("\n");
}

const prompt = (p: Pick<ChatPrompt, "id" | "label" | "icon" | "text"> & Partial<ChatPrompt>): ChatPrompt => ({ send: true, voice: false, context: "chat", ...p });

/** The prompt menu for a book in reading mode (in place of the study prompts). */
export const READING_PROMPTS: ChatPrompt[] = [
  prompt({ id: "r-explain", label: "Explain", icon: "help", text: "Explain this passage in plain modern English: what's happening, and anything a reader could miss (irony, allusions, period details, what's left unsaid)." }),
  prompt({ id: "r-craft", label: "Why it works", icon: "sparkles", text: "Why does this writing work? Break down the craft (word choice, rhythm, contrast, setup and payoff), then give me one sentence of my own, about everyday life, built the same way." }),
  prompt({ id: "r-today", label: "Say it today", icon: "message", text: "How would a sharp, articulate person say this in conversation today? Give me three versions, from casual to polished, and say when each fits." }),
  prompt({ id: "r-words", label: "Words", icon: "search", text: "Pick out the words and phrases here worth adding to my vocabulary. For each: what it means here, and a natural modern sentence using it." }),
  prompt({ id: "r-retell", label: "Retell (voice)", icon: "mic", voice: true, context: "section", text: "Voice retell drill: in this recording I explain this passage in my own words, as if telling a friend over dinner. Coach me: was it clear, vivid and well paced? Quote my filler words and flat phrasing, give me a tighter version of what I said, and one thing to try next time." }),
  prompt({ id: "r-discuss", label: "Discuss…", icon: "bulb", send: false, text: "About this passage: " }),
  prompt({ id: "r-recap", label: "Recap so far", icon: "list", context: "notebook", text: "Recap the story so far, up to where I am, in a few short paragraphs, and remind me who the main people are. Nothing past my place." }),
];

// --- the Books shelf ---------------------------------------------------------------------------

/** Whether a notebook is a book on the Books shelf (src/components/Bookshelf.tsx) rather than a notebook. */
export const onShelf = (nb: Pick<NotebookData, "reading"> | null | undefined) => !!nb?.reading && (nb.reading.shelf ?? nb.reading.format === "epub");

export type BookState = "unread" | "reading" | "finished";

/** Where a reader is in a book of `total` sections: how far (0–1) and whether started or finished. */
export function bookProgress(reading: ReadingData, total: number, opened = false): { fraction: number; state: BookState } {
  if (reading.finishedAt) return { fraction: 1, state: "finished" };
  const reached = Math.max(0, reading.reached ?? 0);
  const fraction = total > 1 ? Math.min(1, reached / (total - 1)) : 0;
  return { fraction, state: reached > 0 || opened ? "reading" : "unread" };
}
