# 25 · Chat selection and typing

Follow the [sequence instructions](README.md). Read the repository [AGENTS.md](../../AGENTS.md) and the assigned rows in [project-issues.csv](../../project-issues.csv) (`PS-110`, `PS-085`, `PS-086`, `PS-087`) before editing.

## Overview & Sequencing

This step hardens interactive responsiveness in the web chat panel (`src/components/chat/` and `src/lib/markdown.ts`) right after [Step 24 · Chat history and polling](24-chat-history-and-polling.md) stabilizes thread polling and history synchronization. All four items touch the hot path of selecting threads, typing drafts, streaming replies, and rendering collapsed reasoning:

- **PS-110** fixes a severe UX regression where reselecting the currently open thread clears visible turns for ~7 seconds until the next poll tick.
- **PS-085** eliminates quadratic streaming parse work and cache thrashing in `renderChatMarkdown` / `renderMarkdown`.
- **PS-086** isolates composer typing state from `ChatPanel` / `Conversation` and buffers synchronous `localStorage` draft writes.
- **PS-087** defers Markdown formatting for collapsed `<Thinking>` blocks until expanded or live.

**Cross-cutting invariants & performance rigor:**
- **Next.js 16**: All chat UI files are `"use client"` components; keep client-only browser APIs (`localStorage`, `window`, `document`) guarded against SSR and check `node_modules/next/dist/docs/` if touching any route or navigation APIs.
- **Benchmark comparability**: For `PS-085`, `PS-086`, and `PS-087`, capture before/after measurements on identical deterministic fixtures (e.g., the 1,972-character math+code reply replayed in 250 increments; a 40+ turn thread with collapsed thinking blocks; typing 100 characters in a long thread) and record exact counts (parser invocations, cache size/evictions, `localStorage.setItem` calls, React commits) in the Handoff section.
- **Downstream steps**: [Step 26 · Cards and study correctness](26-cards-and-study-correctness.md) builds on the chat panel's `ReturnedFiles` and `noteTurn` integration (`useChat.ts` lines 128–136), so do not disturb `turnsRef`, `noteTurn`, or `ReturnedFiles` mounting semantics.

## Key Files & References

- [src/components/chat/useChat.ts](../../src/components/chat/useChat.ts) — thread selection (`select`), detail polling (`detailPoll`), draft state (`draft`, `draftNow`), realtime deltas (`onRoomFrame`), and send/upload flow
- [src/components/chat/ChatPanel.tsx](../../src/components/chat/ChatPanel.tsx) — parent layout connecting `useChat`, `ThreadList`, `ThreadSwitcher`, `Conversation`, and `Composer`
- [src/components/chat/Conversation.tsx](../../src/components/chat/Conversation.tsx) — un-memoized turn list rendering `<Message>` per turn
- [src/components/chat/Composer.tsx](../../src/components/chat/Composer.tsx) — textarea auto-resize, attachments, voice/dialogue, queued prompts, and `send`
- [src/components/chat/Message.tsx](../../src/components/chat/Message.tsx) — `<Thinking>`, `renderChatMarkdown(reply)`, code copy buttons, and interactive widgets
- [src/components/chat/ThreadList.tsx](../../src/components/chat/ThreadList.tsx) & [src/components/chat/ThreadSwitcher.tsx](../../src/components/chat/ThreadSwitcher.tsx) — wide history list and narrow popover switcher calling `p.select(t.id)`
- [src/lib/markdown.ts](../../src/lib/markdown.ts) — `renderChatMarkdown`, `renderMarkdown`, `renderInline`, `chatCache`, `cache`, and `chatMarked`
- [src/lib/chat-ui.ts](../../src/lib/chat-ui.ts) — `readDraft`, `writeDraft`, `createPollScheduler`, and `pollDelay`
- Existing tests: [tests/chat-ui-client.test.ts](../../tests/chat-ui-client.test.ts), [tests/chat-ui-helpers.test.ts](../../tests/chat-ui-helpers.test.ts), [tests/chat-realtime.test.ts](../../tests/chat-realtime.test.ts), [tests/markdown-color.test.ts](../../tests/markdown-color.test.ts), [tests/markdown-document.test.ts](../../tests/markdown-document.test.ts)
- Related docs: [docs/developer/09-chat-and-voice.md](../../docs/developer/09-chat-and-voice.md), [docs/developer/09-chat-and-voice.md](../../docs/developer/09-chat-and-voice.md)

---

## PS-110 · Selecting the active thread clears visible replies until the next refresh

**Medium · Confirmed · Web chat navigation** — Primary: [src/components/chat/useChat.ts](../../src/components/chat/useChat.ts) (near line 148)

### Problem & Root Cause

In `useChat` ([src/components/chat/useChat.ts](../../src/components/chat/useChat.ts), lines 148–159), `select(next)` unconditionally wipes the current conversation state before calling `setId(next)`:

```ts
const select = (next: string) => {
  activeAt.current = Date.now();
  writeDraft(id, draft);
  setDraft(readDraft(next));
  selected.current = next;
  turnsRef.current = [];
  setPendingSettings(null);
  setId(next);
  setTurns([]);
  setThread(threads.find((t) => t.id === next) ?? null);
  since.current = undefined;
};
```

When the user clicks the already-active row in `ThreadList` ([src/components/chat/ThreadList.tsx](../../src/components/chat/ThreadList.tsx), line 63) or `ThreadSwitcher` ([src/components/chat/ThreadSwitcher.tsx](../../src/components/chat/ThreadSwitcher.tsx), line 37), `next === selected.current` (and `next === id`). React bails out of the `id` state change, so the detail-polling `useEffect(..., [id, p.visible, tabVisible])` (lines 265–318) does **not** re-run and `detailPoll.current.refresh()` is never called. Meanwhile `turns` and `turnsRef.current` have been reset to `[]` and `since.current` to `undefined`. In Chromium trials with zero injected API delay, nine selections of the active row left the conversation blank for a **median 7.024 s** (max **7.268 s**) until the next scheduled poll tick arrived.

### Affected Callers & Edge Cases

- **All `select(...)` callers**:
  - `ThreadList.tsx:63` (`onClick={() => p.select(t.id)}`) and `ThreadSwitcher.tsx:37` (`p.select(id); setOpen(false);`).
  - `useChat.ts:187` (iPad chat ping handler already guards `if (threadId !== selected.current) select(threadId); else refresh();`).
  - `useChat.ts:372` (`create()` already guards `if (empty.id !== id) select(empty.id);`).
  - `useChat.ts:445` (`rowAction("delete", ...)` calls `select("")` when deleting the active thread).
  - `useChat.ts:556` (`action("retry", ...)` after `editTurn`), `ChatPanel.tsx:45` (`forkThread`), `ChatPanel.tsx:195` (`editTurn`), `ChatPanel.tsx:201` (`forkThread`) — all pass a new thread ID.
- **Draft preservation**: Reselecting the active thread must not clobber an unsaved or buffered draft (especially once `PS-086` buffers `writeDraft`!).
- **Empty thread (`next === ""`)**: Selecting `""` when already on `""` should remain a clean no-op and not trigger a detail poll for an empty ID.
- **Stale metadata / refresh in place**: If the user intentionally re-clicks the active thread expecting fresh replies, calling `detailPoll.current?.refresh()` in place refreshes turns without clearing `turns`, `turnsRef.current`, or `since.current` (and keeps `loadedId === id` so no loading flicker occurs).

### Implementation Plan

1. In `useChat.ts` inside `select(next)`:
   - Always bump `activeAt.current = Date.now()`.
   - Check `if (next === selected.current)`:
     - Keep `turns`, `turnsRef.current`, `since.current`, `draft`, and `pendingSettings` intact.
     - Update `thread` from `threads.find((t) => t.id === next)` only if `next` is non-empty and a newer summary exists (or leave `thread` untouched and let the in-place refresh update it).
     - If `next` is non-empty, call `detailPoll.current?.refresh()` so any new server turns are fetched in place without blanking the UI.
     - Return early.
2. For `next !== selected.current`, keep the existing switch flow (flush current draft via the `PS-086` draft handle, load `readDraft(next)`, update `selected.current`, clear `turnsRef.current`/`turns`, reset `since.current = undefined`, update `id` and `thread`).
3. Keep `ThreadSwitcher.tsx:36-39` closing the popover on reselection even when `select(id)` takes the same-thread fast path.

### Verification & Regression Tests

- Add unit/component tests in [tests/chat-ui-client.test.ts](../../tests/chat-ui-client.test.ts) (or a dedicated test block):
  - Reselecting the active `id` keeps `turns` visible immediately (length > 0, no blank frame), preserves the current composer draft, does not clear `since`, and triggers an in-place refresh rather than resetting state.
  - Selecting a different thread ID still clears the old turns, saves the old draft, restores the new thread's draft, and loads the new thread's turns.
  - Selecting `""` when already on `""` is a no-op.
- Manual/Playwright UI check: select the active row in both wide history (`ThreadList`) and narrow switcher (`ThreadSwitcher`) with a completed reply and unsent draft; verify zero flicker and instant visibility.

---

## PS-085 · Every rendered answer prefix is parsed and retained as a separate Markdown document

**Medium · Confirmed · Streaming chat performance** — Primary: [src/lib/markdown.ts](../../src/lib/markdown.ts) (near line 141)

### Problem & Root Cause

In [src/lib/markdown.ts](../../src/lib/markdown.ts) (lines 138–160), both `renderChatMarkdown(src)` and `renderMarkdown(src)` cache full HTML output keyed by the entire input string `src`, and clear the entire `Map` whenever `.size > 500`:

```ts
const chatCache = new Map<string, string>();
export function renderChatMarkdown(src: string): string {
  let html = chatCache.get(src);
  if (html === undefined) {
    html = chatMarked.parse(src, { async: false }) as string;
    if (chatCache.size > 500) chatCache.clear();
    chatCache.set(src, html);
  }
  return html;
}
```

During streaming (`t.status === "running"`), `Message.tsx:387` calls `renderChatMarkdown(reply)` on every incoming delta (and `Thinking` on line 62 calls `renderMarkdown(t.thinking)` on every live thinking delta). Every prefix misses the full-string cache, triggers a complete `marked.parse` + KaTeX + `highlight.js` pass over the entire accumulated answer, and inserts that ephemeral prefix into `chatCache`. In the CSV microbenchmark, rendering a 1,972-character math+code reply in 250 increments took **234 ms** cumulatively, and exceeding 500 entries triggered `chatCache.clear()`, evicting completed reusable turns across the conversation.

### Affected Callers & Edge Cases

- **Callers**:
  - [src/components/chat/Message.tsx](../../src/components/chat/Message.tsx): line 387 (`renderChatMarkdown(reply)`) and line 62 (`renderMarkdown(t.thinking)`).
  - [src/components/SectionContent.tsx](../../src/components/SectionContent.tsx) / [src/components/SectionView.tsx](../../src/components/SectionView.tsx) and card faces (`CardFace.tsx`) also call `renderMarkdown` / `renderInline` for static completed text — their cache must not be polluted by streaming chat turns.
- **Exact HTML parity**: Streaming output must match one-shot `renderChatMarkdown(finalText)` byte-for-byte once the turn finishes (and ideally at every block boundary). Be careful with constructs that span blank lines or fences:
  - Fenced code blocks (```` ``` ```` / `~~~`) and ```` ```interactive ```` widgets (which check `closed` via `/\n[ \t]*(`{3,}|~{3,})[ \t]*\n*$/` in `markdown.ts:123`).
  - Block math (`$$...$$` and `\[...\]`).
  - Callout blocks (`:::tip ... :::`, which in `markdown.ts:79` can run to EOF while unclosed).
  - Reference-style link definitions (`[id]: https://...`) and GFM tables / multi-paragraph lists.
- **Interactive widget stability**: Re-parsing an already-closed ```` ```interactive ```` block on every subsequent token can cause `dangerouslySetInnerHTML` to recreate the `<iframe>` if the rendered HTML string changes or if the DOM node is replaced. Note that `Message.tsx:167-215` also attaches copy buttons and iframe theme listeners in `useEffect(..., [t.output])`.
- **Cache eviction policy**: Replacing `chatCache.clear()` with bounded LRU eviction (delete oldest key via `chatCache.keys().next().value`, and touch on hit via `delete` + `set`) prevents cliff-edge eviction of finished turns even across long multi-thread sessions.

### Implementation Plan

1. **Separate completed vs. streaming rendering** in [src/lib/markdown.ts](../../src/lib/markdown.ts):
   - Add an optional `{ streaming?: boolean }` parameter (or dedicated `renderStreamingChatMarkdown(src, key)` / `renderChatMarkdown(src, { streaming })`) so active streaming prefixes are **never** inserted into `chatCache` (or `cache` for live thinking).
   - Switch `chatCache`, `cache`, and `inlineCache` from `if (map.size > 500) map.clear()` to bounded LRU eviction (e.g., max 500 entries, evict oldest single entry on insert, refresh recency on hit).
2. **Reuse completed top-level blocks during streaming**:
   - In `markdown.ts`, implement a small incremental block renderer (or streaming state keyed by `jobId` / turn) that uses `chatMarked.lexer(src)` (or safe top-level block splitting when not inside an open fence, `$$`, or `:::callout`) to split `src` into stable prefix tokens and the trailing active block:
     - Only tokenize/render the stable prefix tokens once (memoizing rendered HTML per completed block token/raw text in a small bounded streaming buffer), and re-parse only the trailing unfinished block on each delta.
     - Fall back to a direct uncached `chatMarked.parse(src, { async: false })` if the document contains reference link definitions (`/^\[[^\]]+\]:/m`) or unclosed multi-block constructs where prefix/suffix splitting could diverge from one-shot parsing.
   - When the turn transitions out of `"running"` (completed), render through the normal `chatCache` path (or promote the final verified HTML into `chatCache`) so revisiting the turn is an O(1) cache hit and matches one-shot `renderChatMarkdown(finalText)` identically.
3. **Wire `streaming` in `Message.tsx`**:
   - Pass `streaming={t.status === "running"}` (or `active`) to `renderChatMarkdown(reply, { streaming: t.status === "running" })` at line 387 and to `renderMarkdown(t.thinking, { streaming: live })` inside `Thinking`.
   - Optionally throttle/defer rapid streaming markdown renders with `useDeferredValue` or a single-frame batch if deltas arrive faster than 60 fps, while keeping the final completed text synchronous.

### Verification & Regression Tests

- Add tests in [tests/markdown-document.test.ts](../../tests/markdown-document.test.ts) (or a new `tests/markdown-streaming.test.ts`):
  - **250-increment replay benchmark**: Replay a ~2,000-character math (`$$...$$`, `$...$`), fenced code, callout (`:::tip`), and `interactive` widget reply in 250 increments. Assert:
    1. Final rendered HTML equals one-shot `renderChatMarkdown(fullText)` exactly.
    2. Completed-turn `chatCache` entries seeded beforehand are **not** evicted by 600 streaming increments.
    3. Cumulative parse time is substantially lower than the 234 ms baseline (record before/after ms on the same machine/fixture in Handoff).
  - Edge cases: unclosed `$$`, unclosed ```` ```interactive ````, unclosed `:::warn`, reference links `[a][1]\n\n[1]: https://example.com`, and LRU eviction preserving hot finished entries.

---

## PS-086 · Typing a draft synchronously saves it and updates the conversation parent on every edit

**Low · Confirmed · Chat composer performance** — Primary: [src/components/chat/ChatPanel.tsx](../../src/components/chat/ChatPanel.tsx) (near line 230)

### Problem & Root Cause

In [src/components/chat/ChatPanel.tsx](../../src/components/chat/ChatPanel.tsx) (lines 227–234):

```tsx
<Composer
  {...p}
  draft={c.draft}
  setDraft={(s) => {
    c.setDraft(s);
    writeDraft(id, s);
  }}
  ...
/>
```

Every keystroke in the composer textarea does two expensive things synchronously:
1. Calls `writeDraft(id, s)` ([src/lib/chat-ui.ts](../../src/lib/chat-ui.ts), line 63), which invokes `localStorage.setItem("padsync.chat.draft." + id, JSON.stringify(s))` on every character.
2. Calls `c.setDraft(s)` in `useChat` ([src/components/chat/useChat.ts](../../src/components/chat/useChat.ts), line 93), which triggers a full re-render of `ChatPanel` → `ThreadList` → `Conversation` (un-memoized) → every `<Message>` in the thread (also un-memoized, and receiving fresh inline closures `suggest`, `edit`, `fork` from `ChatPanel.tsx:188-206` and `action`, `modelLabel`, `priceOf` from `useChat.ts`).

In a long thread with dozens of turns, every keystroke reconciles the entire message list and blocks the main thread on synchronous storage I/O.

### Affected Callers & Edge Cases

- **External draft mutations that must keep working**:
  - `Conversation` empty-state suggestion buttons (`ChatPanel.tsx:188-192`: `suggest(text)` sets draft and focuses composer).
  - `Message` fork action (`ChatPanel.tsx:199-206`: `fork(turn, question)` selects the forked thread and sets its draft to `question`).
  - `Composer` queued iPad prompts (`Composer.tsx:167-180`: `takeQueued` writes `q.prompt.text` into the composer when `!sending`).
  - `useChat.ts:150-151` (`select(next)`): must flush the current thread's buffered draft before switching to `next`, and load `readDraft(next)` into the composer.
  - `useChat.ts:539-541` (`send(...)`): after upload completes, clears the box **only if** the current draft still matches `sentText` (`draftNow.current.trim() === sentText`) so a new draft typed during a slow upload is never erased!
- **Guaranteed final flush**: Debounced persistence must never lose the tail of a draft when the user:
  - Switches threads (`select`),
  - Presses Send,
  - Blurs the textarea,
  - Closes/reloads the tab or navigates away (`pagehide`, `visibilitychange` when `hidden`, and component unmount cleanup).
- **Composer auto-resize**: `Composer.tsx:73-78` runs `useLayoutEffect` on `[draft]` to resize the textarea height; keeping `draft` local inside `Composer` preserves this seamlessly.

### Implementation Plan

1. **Isolate draft typing state from `ChatPanel` / `Conversation`**:
   - Move interactive `draft` state out of `useChat` into `Composer` (or a small `useDraft(threadId)` hook inside `Composer`), keyed by `threadId` (or synced when `threadId` changes).
   - Expose a tiny ref/imperative handle (`ComposerHandle`: `{ getDraft(): string; setDraft(text: string): void; flush(): void; focus(): void }`) or pass a `draftRef` + imperative setter from `ChatPanel` to `Composer` so:
     - `useChat.select(next)` calls `composerRef.current?.flush()` before switching threads.
     - `ChatPanel`'s `suggest` and `fork` call `composerRef.current?.setDraft(text)` + `focus()`.
     - `useChat.send` reads `composerRef.current?.getDraft()` (replacing `draftNow.current`) and clears via `composerRef.current?.setDraft("")` when `getDraft().trim() === sentText`.
2. **Buffer `writeDraft` with guaranteed flush**:
   - Debounce `writeDraft(threadId, value)` (e.g., 250–300 ms `setTimeout`), storing the pending `{ threadId, value }` in a ref.
   - Flush immediately (cancelling the timer and calling `writeDraft`) on: `textarea` `onBlur`, thread switch (`threadId` change / `select`), `send`, `window` `pagehide` / `document` `visibilitychange` (`hidden`), and unmount.
3. **Memoize `Conversation` and `Message` with stable props**:
   - Wrap `Conversation` and `Message` in `React.memo`.
   - Stabilize `action`, `modelLabel`, `priceOf` in `useChat.ts` and `suggest`, `edit`, `fork` in `ChatPanel.tsx` with `useCallback` (using refs for `id`/`turns` where needed so handlers don't change identity on unrelated state ticks like `now` or `menuOpen`).

### Verification & Regression Tests

- Add tests in [tests/chat-ui-client.test.ts](../../tests/chat-ui-client.test.ts):
  - **Storage write count**: Type 20 characters rapidly into the composer with fake timers; assert `localStorage.setItem` is called **0** times during the burst and **1** time after the debounce window (or immediately on blur/unmount/thread switch).
  - **Draft recovery**: Verify drafts survive thread switching, reload (`readDraft(id)`), `pagehide`, and slow-upload typing (typing a new draft while a previous send is uploading must not be cleared when the upload completes).
  - **Reconciliation count**: Render `ChatPanel` / `Conversation` with 20 turns and a render-counter spy on `Message`; type 10 characters and assert **0** `Message` re-renders occur.
- Profile typing in a long thread (40+ turns) in Chromium before/after and record render count, storage writes, and frame time in Handoff.

---

## PS-087 · Collapsed thinking text is formatted before the visibility check

**Low · Confirmed · Chat rendering** — Primary: [src/components/chat/Message.tsx](../../src/components/chat/Message.tsx) (near line 62)

### Problem & Root Cause

In [src/components/chat/Message.tsx](../../src/components/chat/Message.tsx) (lines 54–79), `Thinking` invokes `renderMarkdown(t.thinking)` unconditionally on line 62, **before** checking whether `live` or `open` is true:

```tsx
function Thinking({ turn: t, live }: { turn: Turn; live: boolean }) {
  const [open, setOpen] = useState(false);
  ...
  if (!t.thinking) return null;
  const text = <div className="prose-pad chat-prose chat-thinking-text break-words" dangerouslySetInnerHTML={{ __html: renderMarkdown(t.thinking) }} />;
  if (live) return <div ref={box} ...>{text}</div>;
  const secs = thoughtSeconds(t.trace);
  return (
    <div>
      <button ... onClick={() => setOpen(!open)}>...</button>
      {open && <div className="mt-1 border-l-2 border-slate-200 pl-3">{text}</div>}
    </div>
  );
}
```

When opening any completed thread with cold caches, `live` is `false` and `open` is `false` for every turn, yet React evaluates `renderMarkdown(t.thinking)` for every turn that has reasoning text — paying full Marked + KaTeX + `highlight.js` costs for hidden DOM that is never mounted.

### Affected Callers & Edge Cases

- `Thinking` is rendered once per turn at [src/components/chat/Message.tsx](../../src/components/chat/Message.tsx) line 382: `<Thinking turn={t} live={active && !t.output} />`.
- **Live thinking → answer transition**: While `live` is `true` (`active && !t.output`), thinking streams visibly and must render using the streaming path from `PS-085` (`renderMarkdown(t.thinking, { streaming: true })`) so streaming thinking prefixes don't pollute `cache`. Once `t.output` arrives (`live` becomes `false`), `open` is `false` and thinking collapses without re-formatting.
- **Expansion & re-render**: Clicking the toggle button sets `open = true`, which formats `t.thinking` on demand (and `useMemo` avoids re-calling `renderMarkdown` if `Thinking` re-renders for unrelated reasons while open).

### Implementation Plan

1. In `Thinking` ([src/components/chat/Message.tsx](../../src/components/chat/Message.tsx), lines 54–79):
   - Compute `const visible = live || open;` and memoize the formatted HTML only when visible:
     ```tsx
     const html = useMemo(
       () => (visible && t.thinking ? renderMarkdown(t.thinking, { streaming: live }) : null),
       [visible, t.thinking, live],
     );
     ```
   - Remove the eager `const text = ...` element construction before the `if (live)` check.
   - Render `<div className="prose-pad chat-prose chat-thinking-text break-words" dangerouslySetInnerHTML={{ __html: html }} />` only inside `if (live)` and `{open && html && (...)}`.

### Verification & Regression Tests

- Add a unit test in [tests/chat-ui-client.test.ts](../../tests/chat-ui-client.test.ts) (spying on `renderMarkdown` from `@/lib/markdown`):
  - Render `<Message>` with a completed turn containing `t.thinking` and cold cache; assert `renderMarkdown` is called **0** times while collapsed.
  - Click the `"Thought for … s"` / `"Thinking"` toggle button (`aria-expanded="false"` → `"true"`); assert `renderMarkdown` is called **1** time and the formatted reasoning appears.
  - Render `<Message>` with `t.status === "running"`, `t.output === ""`, and non-empty `t.thinking` (`live === true`); assert `renderMarkdown` is called immediately and auto-scrolls.

---

## Step-Wide Verification Gate

Run all of the following before marking items complete:

```bash
npm test
npm run typecheck
npm run lint
```

Targeted fast loops while iterating:
```bash
npx vitest run tests/chat-ui-client.test.ts tests/chat-ui-helpers.test.ts tests/chat-realtime.test.ts tests/markdown-document.test.ts tests/markdown-color.test.ts
```

## Handoff

Verification run (2026-12-04): `npm test` ✓ (145 files, 1,402 tests); `npm run typecheck` ✓; `npm run lint` ✓. New: `tests/markdown-streaming.test.ts`, `tests/chat-ui-render.test.ts` (jsdom; renders the real `useChat`, `Conversation` and `Message` with the network mocked). Pending: the manual Chromium pass in a signed-in chat (reselect in the wide list and the narrow switcher, typing in a 40-turn thread with the profiler) — the render tests cover the behaviour, but frame times weren't profiled in a browser here.

- [ ] PS-110 — Fixed in code (pending: the manual Chromium reselect check in the wide list and narrow switcher). `select(next)` in `src/components/chat/useChat.ts` returns early for the chat already open: nothing is cleared (turns, cursors, draft, pending settings), and its detail poll refreshes in place; `""` again is a no-op. Switching to another chat is unchanged, and now saves pending drafts first. `ThreadSwitcher` still closes its popover (it calls `select` then closes). Tests: reselecting keeps the reply in every render, keeps the draft, and polls with `sinceRev` (in place, not from scratch); switching saves one draft, restores the other and loads the other chat's turns; reselecting the new one keeps its turns ✓.
- [x] PS-085 — Fixed. `renderChatMarkdown` / `renderMarkdown` (`src/lib/markdown.ts`) take `{ streaming }`: streaming text is lexed whole (so blocks split exactly as in a one-shot render), every finished top-level block is rendered once and kept in a separate block cache, and only the last block is rendered again; text with reference-link definitions renders whole, uncached. Streaming text never enters the document caches, which now evict their least recently used entry instead of clearing at 500 (also `renderInline`). `Message` passes `streaming` for a running turn's answer and live thinking. Tests: all 250 prefixes of a 2,247-character reply with headings, inline/display maths, `\[…\]`, a callout, a list, a table, Python and an interactive widget render identically to one-shot; so do prefixes with an unclosed `$$`, an unclosed widget, an unclosed callout, reference links and a growing list; streaming thinking too; 50 finished turns stay cached through 600 streaming increments; the LRU keeps a recently used entry and drops the oldest ✓. Benchmark (same 250 increments, jsdom/Node, one run): rendering every prefix whole 113.4 ms, streaming 42.7 ms.
- [ ] PS-086 — Fixed in code (pending: profiling typing in a 40-turn thread in Chromium for render count, storage writes and frame time). Drafts are saved by `saveDraftSoon` (`src/lib/chat-ui.ts`) 300 ms after typing pauses; `flushDrafts` saves at once on the composer's blur, a thread switch, after a send's upload, `pagehide`, the page hiding, and the panel unmounting; `writeDraftNow` replaces a pending save (suggestions, forks). Typing still updates `useChat`'s draft, but no turn re-renders: `Conversation` and `Message` are memoized; `useChat`'s `accounts`, `modelLabel`, `priceOf` are memoized and `action` has one identity calling the latest code; `ChatPanel`'s `suggest`, `edit`, `fork` likewise. The slow-upload rule (clear the box only if it still holds what was sent) is kept, with drafts flushed before it reads storage. Tests: 20 keystrokes write storage 0 times, then once after the pause, and a flush writes the tail; with 20 turns, typing 10 characters re-renders no `Message` ✓.
- [x] PS-087 — Fixed. `Thinking` (`src/components/chat/Message.tsx`) formats its text only when live or opened (`useMemo` on visibility, text and liveness), streaming while live. Tests (spying on `renderMarkdown`): a finished turn with thinking formats nothing while folded, once when opened (showing the formatted text), and a live turn formats at once ✓.

[Previous step](24-chat-history-and-polling.md) · [Next step](26-cards-and-study-correctness.md)
