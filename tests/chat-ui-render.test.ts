// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "@/lib/chat-types";

// Rendering the chat (PS-110, PS-086, PS-087): reselecting the open chat, typing a draft, and
// folded thinking, with the network mocked.

const { getThread, createThread, sendTurn, renders } = vi.hoisted(() => ({
  getThread: vi.fn(), createThread: vi.fn(), sendTurn: vi.fn(), renders: { markdown: 0, message: 0 },
}));

vi.mock("@/lib/chat-api", async (original) => ({
  ...(await original<typeof import("@/lib/chat-api")>()),
  getThread,
  createThread,
  sendTurn,
  listThreads: vi.fn(async () => ({ threads: [], bridgeSeenAt: null })),
  getCatalog: vi.fn(async () => ({ accounts: [] })),
  getPricing: vi.fn(async () => ({ prices: {} })),
  getUsage: vi.fn(async () => ({ accounts: [] })),
  getPrefs: vi.fn(async () => ({ prefs: {}, updatedAt: {} })),
  addTrace: vi.fn(async () => ({})),
}));
vi.mock("@/lib/sync-socket", () => ({ onRoomFrame: () => () => {}, roomSocketOpen: () => false }));
vi.mock("@/lib/offline-ask", async (original) => ({
  ...(await original<typeof import("@/lib/offline-ask")>()),
  enqueueAsk: vi.fn(),
}));
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: () => undefined }));
vi.mock("@/lib/db", () => ({ deviceKind: () => "desktop" }));
vi.mock("@/lib/study", () => ({ noteTurn: vi.fn(), startStudyRecorder: () => () => {} }));
vi.mock("@/lib/chat-handoff", async (original) => ({ ...(await original<typeof import("@/lib/chat-handoff")>()), publishChatFocus: vi.fn(async () => {}), latestChatPing: vi.fn() }));
vi.mock("@/lib/markdown", async (original) => {
  const real = await original<typeof import("@/lib/markdown")>();
  return { ...real, renderMarkdown: (src: string, o?: { streaming?: boolean }) => (renders.markdown++, real.renderMarkdown(src, o)) };
});

const turn = (over: Partial<Turn> = {}): Turn => ({
  jobId: "j1", turn: 1, question: "Why?", output: "Because.", outputOffset: 0, context: null, attachments: [], agent: "claude", options: {},
  status: "done", error: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:01.000Z", finishedAt: "2026-12-01T00:00:01.000Z",
  resultFiles: [], rev: 3, ...over,
});

let host: HTMLDivElement;
let root: Root;
const render = async (node: ReactNode) => act(async () => root.render(node));
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  getThread.mockReset();
  localStorage.clear();
  renders.markdown = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("reselecting the open chat (PS-110)", () => {
  it("keeps its replies and draft on screen and refreshes in place", async () => {
    const { useChat } = await import("@/components/chat/useChat");
    getThread.mockImplementation(async () => ({ thread: { id: "t1", title: "T", updatedAt: "x" }, turns: [turn()], bridgeSeenAt: null, now: "2026-12-01T00:00:02.000Z", rev: 3 }));
    const seen: ReturnType<typeof useChat>[] = [];
    function Harness() {
      seen.push(useChat({ notebookId: "nb", visible: true }));
      return null;
    }
    await render(createElement(Harness));
    await act(async () => seen.at(-1)!.select("t1"));
    await flush();
    expect(seen.at(-1)!.turns.map((t) => t.output)).toEqual(["Because."]);
    await act(async () => seen.at(-1)!.setDraft("half a question"));
    const before = getThread.mock.calls.length;
    const rendersBefore = seen.length;
    await act(async () => seen.at(-1)!.select("t1"));
    // Not one render without the replies, and the draft as typed.
    expect(seen.slice(rendersBefore).every((c) => c.turns.length === 1)).toBe(true);
    expect(seen.at(-1)!.draft).toBe("half a question");
    await flush();
    expect(getThread.mock.calls.length).toBeGreaterThan(before);
    // An in-place refresh asks for what changed since, not the whole thread again.
    expect(getThread.mock.calls.at(-1)![1]).toMatchObject({ sinceRev: 3 });
  });

  it("still switches to another chat, saving one draft and restoring the other", async () => {
    const { useChat } = await import("@/components/chat/useChat");
    getThread.mockImplementation(async (id: string) => ({ thread: { id, title: id, updatedAt: "x" }, turns: [turn({ jobId: `${id}-1`, output: `answer in ${id}` })], bridgeSeenAt: null, now: "n", rev: 1 }));
    localStorage.setItem("padsync.chat.draft.t2", JSON.stringify("draft of t2"));
    const seen: ReturnType<typeof useChat>[] = [];
    function Harness() {
      seen.push(useChat({ notebookId: "nb", visible: true }));
      return null;
    }
    await render(createElement(Harness));
    await act(async () => seen.at(-1)!.select("t1"));
    await flush();
    await act(async () => seen.at(-1)!.setDraft("draft of t1"));
    await act(async () => seen.at(-1)!.select("t2"));
    expect(seen.at(-1)!.draft).toBe("draft of t2");
    expect(JSON.parse(localStorage.getItem("padsync.chat.draft.t1")!)).toBe("draft of t1");
    await flush();
    expect(seen.at(-1)!.turns.map((t) => t.output)).toEqual(["answer in t2"]);
    // "" again is nothing.
    await act(async () => seen.at(-1)!.select("t2"));
    expect(seen.at(-1)!.turns).toHaveLength(1);
  });
});

describe("the pictures a question was sent with", () => {
  const attachments = [
    { path: "notebook.md", mime: "text/markdown", size: 5 },
    { path: "renders/03-vectors.png", mime: "image/png", size: 9 },
    { path: "assets/s-1.png", mime: "image/png", size: 9 },
  ];
  const props = { notebookId: "nb", sections: [], action: () => {}, edit: async () => {}, fork: async () => {}, queued: false, modelLabel: "", accounts: [], cost: null };
  const pictures = () => [...host.querySelectorAll<HTMLButtonElement>("[data-sent-pictures] button[title]")];

  it("shows the page as the AI got it, larger on a click, and nothing once it's let go", async () => {
    const { Message } = await import("@/components/chat/Message");
    await render(createElement(Message, { ...props, last: true, turn: turn({ attachments }) }));
    expect(pictures().map((b) => b.querySelector("img")!.getAttribute("src"))).toEqual(["/api/chat/turns/j1/file?path=renders%2F03-vectors.png"]);
    await act(async () => pictures()[0].click());
    expect(host.querySelector("[role=dialog] img")!.getAttribute("src")).toBe("/api/chat/turns/j1/file?path=renders%2F03-vectors.png");
    await act(async () => host.querySelector<HTMLButtonElement>("[role=dialog] [data-autofocus]")!.click());
    expect(host.querySelector("[role=dialog]")).toBeNull();
    await act(async () => { pictures()[0].querySelector("img")!.dispatchEvent(new Event("error")); });
    expect(pictures()).toHaveLength(0);
    // The room keeps them for the latest question only.
    await render(createElement(Message, { ...props, last: false, turn: turn({ attachments }) }));
    expect(pictures()).toHaveLength(0);
  });
});

describe("sending from New chat", () => {
  const thread = { id: "t1", agent: "claude", options: {}, updatedAt: "x" };
  const question = "How can I split (1, 2) into two vectors?";
  const sent = { turn: turn({ question, status: "queued", output: "" }) };

  async function composer() {
    const { useChat } = await import("@/components/chat/useChat");
    const { saveDraftSoon, flushDrafts } = await import("@/lib/chat-ui");
    createThread.mockResolvedValue({ thread });
    getThread.mockResolvedValue({ thread, turns: [], bridgeSeenAt: null, now: "n" });
    sendTurn.mockResolvedValue(sent);
    let chat!: ReturnType<typeof useChat>;
    function Harness() {
      chat = useChat({ notebookId: "nb", visible: true });
      return null;
    }
    const type = (text: string) => act(async () => {
      chat.setDraft(text);
      saveDraftSoon(chat.id, text);
    });
    await render(createElement(Harness));
    await type(question);
    return {
      current: () => chat,
      type,
      send: () => chat.send(chat.draft.trim(), null, [], {}),
      async reload() {
        flushDrafts();
        await render(null);
        await render(createElement(Harness));
        expect(chat.id).toBe("");
        return chat.draft;
      },
    };
  }

  it("does not restore the first question on reload after the thread gets its ID", async () => {
    const c = await composer();
    await act(c.send);
    expect(c.current().turns[0].question).toBe(question);
    expect(c.current().draft).toBe("");
    expect(await c.reload()).toBe("");
  });

  it("keeps a rejected first question available for retry", async () => {
    const c = await composer();
    sendTurn.mockRejectedValueOnce(new Error("Send failed"));
    await act(async () => { await expect(c.send()).rejects.toThrow("Send failed"); });
    expect(c.current().draft).toBe(question);
    expect(await c.reload()).toBe(question);
  });

  it("clears the draft once the offline queue takes the question", async () => {
    const { OfflineError, enqueueAsk } = await import("@/lib/offline-ask");
    const c = await composer();
    sendTurn.mockRejectedValueOnce(new OfflineError("Offline"));
    await act(c.send);
    expect(enqueueAsk).toHaveBeenCalledWith(expect.objectContaining({ question, threadId: thread.id }));
    expect(c.current().draft).toBe("");
    expect(await c.reload()).toBe("");
  });

  it("does not clear a separate draft already saved on the destination thread", async () => {
    const c = await composer();
    localStorage.setItem("padsync.chat.draft.t1", JSON.stringify(question));
    await act(c.send);
    expect(c.current().draft).toBe(question);
    expect(await c.reload()).toBe("");
    await act(async () => c.current().select(thread.id));
    expect(c.current().draft).toBe(question);
  });

  it("keeps a newer draft typed while the first turn is sending", async () => {
    const c = await composer();
    const pending = Promise.withResolvers<typeof sent>();
    sendTurn.mockReturnValueOnce(pending.promise);
    let sending!: Promise<void>;
    await act(async () => { sending = c.send(); });
    await c.type("What about the negative vector?");
    await act(async () => { pending.resolve(sent); await sending; });
    expect(c.current().draft).toBe("What about the negative vector?");
    expect(await c.reload()).toBe("");
    await act(async () => c.current().select(thread.id));
    expect(c.current().draft).toBe("What about the negative vector?");
  });

  it("leaves an unrelated New chat draft alone when a toolbar prompt sends its own text", async () => {
    const c = await composer();
    await act(() => c.current().send("Explain this page", null, [], {}));
    expect(await c.reload()).toBe(question);
  });
});

describe("typing a draft (PS-086)", () => {
  it("saves once typing pauses, and at once on blur or leaving", async () => {
    vi.useFakeTimers();
    try {
      const { saveDraftSoon, flushDrafts, DRAFT_SAVE_MS } = await import("@/lib/chat-ui");
      const setItem = vi.spyOn(Storage.prototype, "setItem");
      for (const ch of "twenty characters!!!") saveDraftSoon("t1", `x${ch}`);
      expect(setItem).not.toHaveBeenCalled();
      vi.advanceTimersByTime(DRAFT_SAVE_MS);
      expect(setItem).toHaveBeenCalledTimes(1);
      saveDraftSoon("t1", "tail");
      flushDrafts();
      expect(JSON.parse(localStorage.getItem("padsync.chat.draft.t1")!)).toBe("tail");
      setItem.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-renders no turn while a draft is typed", async () => {
    const { Conversation } = await import("@/components/chat/Conversation");
    const { useCallback, useState } = await import("react");
    const { Message } = await import("@/components/chat/Message");
    const counted = vi.spyOn(Message as unknown as { type: (...a: unknown[]) => unknown }, "type");
    let type!: (s: string) => void;
    const turns = Array.from({ length: 20 }, (_, i) => turn({ jobId: `j${i}`, turn: i + 1, output: `answer ${i}` }));
    // As ChatPanel passes them: the notebook's sections and the memoized logins keep their identity.
    const sections: never[] = [];
    const accounts: never[] = [];
    function Panel() {
      const [draft, setDraft] = useState("");
      type = setDraft;
      const action = useCallback(() => {}, []);
      const label = useCallback(() => "Claude", []);
      const price = useCallback(() => null, []);
      const noop = useCallback(async () => {}, []);
      return createElement("div", null,
        createElement(Conversation, { turns, notebookId: "nb", sections, action, edit: noop, fork: noop, modelLabel: label, priceOf: price, accounts, suggest: action, loading: false }),
        createElement("textarea", { value: draft, readOnly: true }));
    }
    await render(createElement(Panel));
    const first = counted.mock.calls.length;
    for (const ch of "ten chars!") await act(async () => type(ch));
    expect(counted.mock.calls.length).toBe(first);
    counted.mockRestore();
  });
});

describe("folded thinking (PS-087)", () => {
  it("formats thinking only when it shows", async () => {
    const { Message } = await import("@/components/chat/Message");
    const props = { notebookId: "nb", sections: [], last: true, action: () => {}, edit: async () => {}, fork: async () => {}, queued: false, modelLabel: "Claude", accounts: [], cost: null };
    await render(createElement(Message, { ...props, turn: turn({ thinking: "Some *careful* reasoning about $x^2$." }) }));
    expect(renders.markdown).toBe(0);
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!;
    expect(toggle.textContent).toMatch(/Thinking|Thought for/);
    await act(async () => toggle.click());
    expect(renders.markdown).toBe(1);
    expect(host.querySelector(".chat-thinking-text")?.innerHTML).toContain("<em>careful</em>");
    // Live thinking folds into the same line (P-09); opened, it shows what's streaming.
    await render(createElement(Message, { ...props, turn: turn({ jobId: "j2", status: "running", output: "", thinking: "Working it out" }) }));
    const folded = host.querySelector<HTMLButtonElement>(".chat-thinking-text") ? null : host.querySelector<HTMLButtonElement>("button[aria-expanded=false]");
    if (folded) await act(async () => folded.click());
    expect(host.querySelector(".chat-thinking-text")?.textContent).toContain("Working it out");
  });
});

describe("a question on its way (performance plan 2.1)", () => {
  it("shows the question and its stage before the server's turn exists, then gives way to it", async () => {
    const { Conversation } = await import("@/components/chat/Conversation");
    const noop = async () => {};
    const base = { notebookId: "nb", sections: [], action: () => {}, edit: noop, fork: noop, modelLabel: () => "", priceOf: () => null, accounts: [], suggest: () => {}, loading: false };
    const outgoing = { threadId: null, question: "What is a group?", stage: "sending" as const, since: Date.now(), files: 0, bytes: 12_400 };
    await render(createElement(Conversation, { ...base, turns: [], outgoing }));
    expect(host.querySelector("[data-outgoing-turn]")?.textContent).toContain("What is a group?");
    expect(host.textContent).toContain("Sending (12 KB)…");
    expect(host.textContent).not.toContain("What are we working on?");
    await render(createElement(Conversation, { ...base, turns: [turn({ question: "What is a group?", status: "queued", output: "" })], outgoing: null }));
    expect(host.querySelector("[data-outgoing-turn]")).toBeNull();
    expect(host.textContent).toContain("Waiting for the Mac…");
  });
});

describe("a voice message on its way (performance plan 2.7)", () => {
  it("says it's transcribing until the Mac sends the words back", async () => {
    const { Conversation } = await import("@/components/chat/Conversation");
    const noop = async () => {};
    const base = { notebookId: "nb", sections: [], action: () => {}, edit: noop, fork: noop, modelLabel: () => "", priceOf: () => null, accounts: [], suggest: () => {}, loading: false };
    const voice = { path: "voice-message.webm", mime: "audio/webm", size: 1000 };
    await render(createElement(Conversation, { ...base, turns: [turn({ question: "", status: "running", output: "", attachments: [voice] as Turn["attachments"] })] }));
    expect(host.textContent).toContain("Transcribing…");
    await render(createElement(Conversation, { ...base, turns: [turn({ question: "What is a coset?", status: "running", output: "", attachments: [voice] as Turn["attachments"] })] }));
    expect(host.textContent).toContain("Thinking…");
  });
});
