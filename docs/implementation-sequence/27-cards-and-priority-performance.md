# 27 · Cards and priority performance

Follow the [sequence instructions](README.md). Read the repository [AGENTS.md](../../AGENTS.md) and the assigned rows in [project-issues.csv](../../project-issues.csv) (`PS-102`, `PS-103`, `PS-104`, `PS-106`) before editing.

## Overview & Sequencing

This step removes four O(N) / O(N×M) performance bottlenecks in the cards and course-priority subsystem once [Step 26 · Cards and study correctness](26-cards-and-study-correctness.md) has locked down card correctness semantics:

- **PS-102** eliminates the quadratic O(cards × states) scan inside `mastery()` (`src/lib/priority.ts`), dropping 10,000-card priority ranking from ~253 ms to ~3 ms.
- **PS-103** replaces the full library-wide `liveCards()` read and sort in `CardsView`'s deck picker (`withCards`) with lightweight indexed notebook-ID lookup.
- **PS-104** replaces full `cardStates()` reloads on every grade in "All cards" mode with targeted incremental state-map updates while preserving remote sync and undo invalidation.
- **PS-106** windows the Browse listbox in `CardsView` so switching from Review → Browse no longer mounts 10,000 DOM rows (~40,000 elements).

**Cross-cutting invariants & performance rigor:**
- **Correctness before speed**: Verify output equivalence *before* timing — identical priority rankings (`PS-102`), identical deck picker options and sort order (`PS-103`), identical next-card sequence/due order/new-card allowance (`PS-104`), and identical selection/keyboard/accessibility semantics (`PS-106`).
- **Comparable benchmarks**: Record fixture sizes (e.g., 10,000 cards / 9,000 states, mixed basic + cloze + suspended + deleted + pending cards), run counts (≥ 7–9 warm samples), and before/after medians in Handoff.
- **Dual storage backend**: Remember `src/lib/cards.ts` runs against both browser Dexie (`db.entities`) and iOS native SQLite (`cardsAppStore()` → `NativeStore` / `StoreBridge.swift`). Any new query helper must work cleanly on both backends.
- **Downstream steps**: Dexie schema changes here (if adding a new compound index such as `[kind+deleted+notebookId]` in `src/lib/db.ts`) should be coordinated with [Step 28 · Library and notebook navigation](28-library-and-notebook-navigation.md), which also benefits from `[kind+deleted+notebookId]` for `PS-094`!

## Key Files & References

- [src/lib/priority.ts](../../src/lib/priority.ts) — `mastery()`, `priorities()`, `importance()`, `urgency()`, `subtree()`
- [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) — `CardsView` (`cards`, `states`, `withCards`, `scopeSelect`) and `Browse` listbox (lines 477–487)
- [src/components/cards/useReview.ts](../../src/components/cards/useReview.ts) — `useReview` (`buildQueue`, `rate`, `undoLast`, `nextDue`)
- [src/lib/cards.ts](../../src/lib/cards.ts) — `liveCards`, `cardStates`, `cardNotebooks`, `buildQueue`, `answer`, `restoreState`, `putCardRows`, `cardsAppStore`
- [src/lib/store-query.ts](../../src/lib/store-query.ts) — `useStoreQuery` bridging `useLiveQuery` and `NativeStore.onChange`
- [src/lib/db.ts](../../src/lib/db.ts) — Dexie `PadDB` schema (currently version 3)
- [src/lib/native-store.ts](../../src/lib/native-store.ts) & [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) — native iOS card store bridge
- Existing tests: [tests/priority.test.ts](../../tests/priority.test.ts), [tests/cards.test.ts](../../tests/cards.test.ts), [tests/cards-ui.test.ts](../../tests/cards-ui.test.ts), [tests/review.test.ts](../../tests/review.test.ts)
- Related docs: [docs/developer/11-studying.md](../../docs/developer/11-studying.md)

---

## PS-102 · Priority ranking scans all review states for each eligible card

**Medium · Confirmed · Course priorities** — Primary: [src/lib/priority.ts](../../src/lib/priority.ts) (near line 118)

### Problem & Root Cause

In [src/lib/priority.ts](../../src/lib/priority.ts) (lines 109–127), `mastery()` scans the entire `states` map inside the `for (const card of cards)` loop, and also copies the `recall` array on every card:

```ts
for (const card of cards) {
  const c = card.data.concept;
  if (!c || card.data.suspended) continue;
  count.set(c, (count.get(c) ?? 0) + 1);
  const prompts = [...states.values()].filter((st) => st.parentId === card.id && !st.deleted);
  ...
  recall.set(c, [...(recall.get(c) ?? []), ...rs]);
}
```

Converting `states.values()` to an array and filtering every entry for every eligible card is O(cards × states) time and O(cards × states) allocations. In the CSV benchmark (10,000 cards, 9,000 states), the nine-sample median was **253.1 ms**; grouping states once by `parentId` dropped it to **3.3 ms** with identical output across all measured sizes.

### Affected Callers & Edge Cases

- `mastery()` is called by `priorities()` ([src/lib/priority.ts](../../src/lib/priority.ts), line 141), which is used by course priority views and course job preparation.
- **Exact behavioral parity**:
  - **Cloze cards**: A single cloze card can have multiple live `CardStateEntity` rows sharing `st.parentId === card.id` (one per cloze number `card.id:1`, `card.id:2`, ...). Grouping into `Map<string, CardStateEntity[]>` preserves all prompts in `states.values()` iteration order.
  - **Missing states**: When a card has fewer live states than `promptsOf(card.data).length`, the `while (rs.length < n) rs.push(0)` loop must still pad with `0`s (including when `statesByCard.get(card.id)` is `undefined`).
  - **Deleted & suspended**: Skip `st.deleted` when building `statesByCard`; skip `!card.data.concept || card.data.suspended` (and `card.deleted` if ever passed) in the card loop.
  - **Nested concepts & unrelated courses**: `subtree(course.concepts ?? [])` aggregates child concept recalls into parent concepts; cards whose `concept` is not in `course.concepts` are harmlessly ignored during subtree aggregation.
  - **Array append**: Push into a mutable `number[]` per concept in `recall` instead of `[...(recall.get(c) ?? []), ...rs]` to avoid O(K²) copying when one concept has many cards.

### Implementation Plan

1. In `mastery()` ([src/lib/priority.ts](../../src/lib/priority.ts), lines 109–127):
   - Before the card loop, build `const statesByCard = new Map<string, CardStateEntity[]>()` in a single pass over `states.values()`, skipping `st.deleted`:
     ```ts
     const statesByCard = new Map<string, CardStateEntity[]>();
     for (const st of states.values()) {
       if (st.deleted) continue;
       let list = statesByCard.get(st.parentId);
       if (!list) statesByCard.set(st.parentId, (list = []));
       list.push(st);
     }
     ```
   - Inside `for (const card of cards)`, look up `const prompts = statesByCard.get(card.id) ?? [];`.
   - Accumulate recall values by pushing into `let bucket = recall.get(c); if (!bucket) recall.set(c, (bucket = [])); bucket.push(...rs);`.

### Verification & Regression Tests

- Expand [tests/priority.test.ts](../../tests/priority.test.ts):
  - **Parity test**: Build a mixed fixture with basic cards, multi-cloze cards, suspended cards, deleted states, missing states, cards from unrelated courses, and multi-level nested concepts. Verify `priorities(...)` matches the exact expected scores, mastery, card counts, levels, and tie-breaking order.
  - **Scale benchmark**: Run `mastery` / `priorities` on 10,000 cards and 9,000 states (9 warm samples); assert median is well below 20 ms (target ~3–5 ms) and record before/after timings in Handoff.

---

## PS-103 · Deck picker loads and sorts every live card to identify notebooks

**Medium · Confirmed · Web card picker** — Primary: [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) (near line 73)

### Problem & Root Cause

In [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) (line 73), the deck dropdown (`scopeSelect`, lines 127–142) discovers which notebooks have at least one live card by calling `liveCards()` with no arguments:

```ts
const withCards = useStoreQuery(async () => new Set((await liveCards()).map((c) => c.notebookId)), [], cardsAppStore);
```

`liveCards()` ([src/lib/cards.ts](../../src/lib/cards.ts), lines 156–159) reads **every** `kind === "card"` row in IndexedDB (deserializing all `front`/`back`/`source` bodies), filters `!r.deleted`, and sorts all of them by `createdAt` and `id` — only for `CardsView` to discard everything except `c.notebookId`. At 10,000 cards, this single query took **111.0 ms** (nine-sample median), even when the user opened a small 10-card deck (`/cards?notebook=<smallId>`).

### Affected Callers & Edge Cases

- **Dexie index synergy with Step 28 (`PS-094`)**: Adding a compound index `[kind+deleted+notebookId]` in [src/lib/db.ts](../../src/lib/db.ts) (version 4) lets Dexie answer *both* `PS-103` (`notebookIdsWithCards()` via `.where("[kind+deleted+notebookId]").between(["card", 0, Dexie.minKey], ["card", 0, Dexie.maxKey]).uniqueKeys()`) **and** `PS-094` (per-notebook section counts via `.keys()`) using **key-only index reads** without deserializing a single entity body!
- **Schema upgrade safety**: Remember `deleted` on `Entity` is `0 | 1` (number). Verify in `tests/schema.test.ts` and `fake-indexeddb` that all existing rows have numeric `0 | 1` for `deleted` and that upgrading from v3 → v4 is additive and non-destructive.
- **iOS NativeStore (`cardsAppStore()`)**: On iOS, `useStoreQuery` runs against `NativeStore` ([src/lib/native-store.ts](../../src/lib/native-store.ts) → [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift)). Either add a lightweight `notebookIdsWithCards` bridge call (`SELECT DISTINCT notebookId FROM entities WHERE kind = 'card' AND deleted = 0`) or fall back cleanly if unavailable.
- **Deck lifecycle edge cases**:
  - Adding the first card to a notebook → notebook appears in `scopeSelect` in alphabetical order.
  - Deleting the last card in a notebook → notebook disappears from `scopeSelect` (unless it is the currently selected `notebookId`, which line 136 explicitly keeps: `n.id === notebookId || withCards?.has(n.id)`).
  - Restoring a deleted card or moving a card between notebooks → `scopeSelect` updates reactively via `useLiveQuery`.
  - Books on the shelf (`onShelf(n.data)`) remain excluded by `cardNotebooks()`.

### Implementation Plan

1. In [src/lib/db.ts](../../src/lib/db.ts), add Dexie `version(4)` adding `[kind+deleted+notebookId]` to `entities`:
   ```ts
   this.version(4).stores({
     entities: "id, kind, dirty, [notebookId+kind], [parentId+kind], [parentId+kind+deleted], [notebookId+hlc], [kind+deleted+notebookId]",
   });
   ```
2. In [src/lib/cards.ts](../../src/lib/cards.ts), export `notebookIdsWithCards(): Promise<Set<string>>`:
   - On Dexie (`!cardsAppStore()`):
     ```ts
     const keys = await db.entities
       .where("[kind+deleted+notebookId]")
       .between(["card", 0, Dexie.minKey], ["card", 0, Dexie.maxKey])
       .uniqueKeys();
     return new Set((keys as [string, number, string][]).map((k) => k[2]).filter(Boolean));
     ```
   - On `cardsAppStore()`: use a lightweight native query if exposed, or fallback to `app.byKind("card")`.
3. In [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) line 73, replace `new Set((await liveCards()).map((c) => c.notebookId))` with `notebookIdsWithCards`.

### Verification & Regression Tests

- Add tests in [tests/cards.test.ts](../../tests/cards.test.ts) and [tests/schema.test.ts](../../tests/schema.test.ts):
  - Verify `notebookIdsWithCards()` returns the exact same set of notebook IDs as `new Set((await liveCards()).map(c => c.notebookId))` across: adding a card, moving a card to another notebook, soft-deleting the last card in a deck, and restoring it.
  - Benchmark `notebookIdsWithCards()` vs `liveCards()` on a 10,000-card fixture (e.g., 20 notebooks × 500 cards) and record before/after medians in Handoff.

---

## PS-104 · Grading in All decks reloads the full review state collection

**Medium · Confirmed · Web card review** — Primary: [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) (near line 70)

### Problem & Root Cause

In [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) (line 70):

```ts
const states = useStoreQuery(() => cardStates(notebookId || undefined), [notebookId], cardsAppStore);
```

When reviewing in **"All notebooks"** (`notebookId === ""`), every call to `rate()` in [src/components/cards/useReview.ts](../../src/components/cards/useReview.ts) (line 25) writes a single `cardstate` entity via `answer(...)` → `putCardRows([next])`. That write invalidates Dexie's `useLiveQuery` on `db.entities.where("kind").equals("cardstate")`, triggering a full reload of **all** review states across the entire library and a full `buildQueue` rebuild. In the CSV benchmark at 10,000 cards, grading + persistence itself took **0.5 ms**, whereas the resulting full state reload + queue rebuild took **120.4 ms** in All decks versus **1.8 ms** in a 100-card deck.

### Affected Callers & Edge Cases

- **Callers & consumers of `states`**:
  - `useReview(cards, states, retention, newPerDay)` ([src/components/cards/useReview.ts](../../src/components/cards/useReview.ts)): passes `states` to `buildQueue` (line 18) and `nextDue` (line 41).
  - `Browse` ([src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx), line 482): passes `p.states` to `stateLabel(c, p.states, now)`.
  - `PhoneCards` (if rendered by `CardsView`) also receives `cards` and `states`.
- **Must preserve reactivity for all mutation sources**:
  1. **Local grading (`rate`)**: updates one `stateId(card.id, n)` row.
  2. **Undo (`undoLast`)**: restores `last.previous` or soft-deletes `last.id` (`restoreState`).
  3. **Remote sync**: `src/lib/sync.ts` pulls remote `cardstate` rows into `db.entities` (emitting sync/Dexie mutations) — the in-memory `Map` MUST reflect remote edits without requiring a page reload!
  4. **Deck switch (`notebookId` change)**: must reset and load the new scope cleanly (ignoring stale in-flight loads from the previous `notebookId`).
  5. **Native iOS store (`cardsAppStore()`)**: keep `useStoreQuery` or incremental patching working when `cardsAppStore()` is non-null.

### Implementation Plan

1. Create a dedicated incremental hook (e.g. `useCardStates(notebookId: string)` in `src/components/cards/` or `src/lib/cards.ts`):
   - **Initial load**: On mount and whenever `notebookId` changes, load `await cardStates(notebookId || undefined)` once into React state (`Map<string, CardStateEntity>`), guarded by a cancellation/generation counter.
   - **Targeted Dexie incremental updates**: Instead of subscribing via `useLiveQuery` (which re-runs the entire table scan on *any* entity write — even non-cardstate writes or single-row grades!), subscribe to Dexie's `db.entities` hooks (`creating`, `updating`, `deleting`) or a lightweight event bus emitted from `putCardRows` + `sync.ts` (for remote pulls):
     - Whenever a `cardstate` row matching `notebookId` (or any `notebookId` when `notebookId === ""`) is created, updated, or deleted, patch **only that key** in the `Map` (producing a shallow-cloned `new Map(prev)` with `next.set(row.id, row)` or `next.delete(row.id)` if `row.deleted`, batched per microtask/transaction so bulk remote pulls trigger a single state update!).
     - Note: Dexie's `table.hook("creating" | "updating" | "deleting")` fires synchronously inside every transaction (both local `putEntities` and remote `sync.ts` pulls!). Collect changed `cardstate` IDs/rows in a transaction-scoped or microtask-batched buffer, and after the transaction commits (`trans.on("complete", ...)`), apply the small delta to the `Map` in O(changed rows)!
   - **Native iOS store**: When `cardsAppStore()` is active, patch local `rate`/`undo` changes immediately and keep `app.onChange` for external updates.
2. Ensure `answer()` in `src/lib/cards.ts` returns the written `CardStateEntity` (if not already) so `useReview` / tests can verify exact state transitions.

### Verification & Regression Tests

- Add tests in [tests/review.test.ts](../../tests/review.test.ts) and [tests/cards-ui.test.ts](../../tests/cards-ui.test.ts):
  - **Equivalence**: Run a sequence of grades (Again/Hard/Good/Easy), undo, card deletion, and simulated remote `cardstate` write via `db.entities.put(...)`; assert that incremental `states` matches a fresh `await cardStates(notebookId)` call after every single step, and that `buildQueue` produces identical `queue`, `counts`, and `nextDue`.
  - **No full reload on grade**: Spy on `db.entities.where` / `cardStates` during grading in All decks (`notebookId === ""`); assert `cardStates` is called **1** time on mount and **0** additional times across 10 consecutive grades + undo.
  - **Latency benchmark**: Measure grade-to-next-card latency at 10,000 cards in All decks before/after and record medians in Handoff.

---

## PS-106 · Switching from Review to Browse mounts the entire filtered deck

**Medium · Confirmed · Web card navigation** — Primary: [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx) (near line 478)

### Problem & Root Cause

In `Browse` ([src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx), lines 477–487), the card list renders every element of `shown` directly into the DOM:

```tsx
<ul role="listbox" aria-label="Cards" className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
  {shown.map((c) => (
    <li key={c.id} role="option" aria-selected={c.id === selected?.id}>
      <button ...>
        <span className="line-clamp-2">{cardSnippet(c.data.front)}</span>
        <span className="text-xs text-slate-400">{c.data.type} · {stateLabel(c, p.states, now)}</span>
      </button>
    </li>
  ))}
</ul>
```

When switching from **Review** to **Browse** on a 10,000-card deck, React mounts 10,000 `<li>` options (~40,135 DOM elements). Independent Chromium benchmarks measured a 7-switch median of **177 ms** (and **333 ms** in a 9-switch run) for 10,000 cards vs. **8 ms** for 100 cards.

### Affected Callers & Edge Cases

- **Selection & keyboard navigation** (`CardsView.tsx:449-466`):
  - `ArrowDown` and `ArrowUp` move `selectedId` through `shown`. When the newly selected index moves outside the visible window, the virtual list MUST scroll smoothly/immediately so the selected option is visible and rendered.
  - Pressing `N` (`add()`, lines 439–447) creates a new card, clears `query`, selects the new card, and focuses `[data-card-front]`. The new card must be scrolled into view.
  - Deleting a card (`remove()`, lines 430–435) selects `shown[i + 1] ?? shown[i - 1]`.
- **Filtering (`query`)**: Typing in `"Search cards"` shrinks `shown`; clamp `scrollTop` so the viewport never sits below the shorter list height, and ensure `selected` falls back gracefully when the previously selected card is filtered out.
- **Accessibility**:
  - Keep `role="listbox"` on the scrollable container and `role="option"`, `aria-selected={c.id === selected?.id}`, `aria-setsize={shown.length}`, and `aria-posinset={index + 1}` on each rendered row so screen readers report the true deck size and position.
- **Responsive layout**: On narrow screens (`max-[640px]:max-h-64`), the container height is ~256 px; on desktop it flexes to viewport height. Use `ResizeObserver` on the scroll container so the visible row count adapts dynamically to window resizes and coarse-pointer row heights (`pointer-coarse:min-h-11`).
- **Tab switch scroll/selection preservation**: Returning from Review → Browse should keep the selected card visible and avoid rendering offscreen rows.

### Implementation Plan

1. Implement a lightweight, self-contained virtualized listbox inside `Browse` (or a small helper component `VirtualCardList` in `src/components/cards/`):
   - Use a deterministic fixed row height (e.g., `64px` on desktop, `76px` on coarse pointer — matching the 2-line `line-clamp-2` + metadata line with `overflow-hidden` so row heights are exact and scroll geometry never jumps) plus an overscan buffer (e.g., 8–10 rows above and below).
   - Measure container `clientHeight` with `ResizeObserver` and track `scrollTop` via `onScroll` (throttled/synced cleanly).
   - Render a spacer `<div style={{ height: shown.length * rowHeight, position: "relative" }}>` with only `shown.slice(start, end)` positioned at `transform: translateY(${start * rowHeight}px)` (or `top: index * rowHeight`).
   - Add a `useEffect` watching `selected?.id` (and `shown`) that scrolls `selectedIndex * rowHeight` into view only when it is outside `[scrollTop, scrollTop + clientHeight - rowHeight]`.
   - When `shown.length` shrinks below current `scrollTop`, clamp `scrollTop` to `Math.max(0, shown.length * rowHeight - clientHeight)`.

### Verification & Regression Tests

- Add tests in [tests/cards-ui.test.ts](../../tests/cards-ui.test.ts):
  - **Windowing assertion**: Render `Browse` with 1,000+ cards (with mocked container `clientHeight = 500`); assert fewer than ~40 `role="option"` elements are mounted in the DOM (not 1,000), and each has accurate `aria-setsize` and `aria-posinset`.
  - **Navigation & filtering**: Select first card, press `ArrowDown` past the initial window, select last card, filter via `"Search cards"`, clear filter, delete a card, and press `N` to add a card — verify `selected` and editor update accurately in every case.
- Chromium benchmark: Repeat Review ↔ Browse switches (7+ trials) at 100 and 10,000 cards; record mounted DOM element count and click-to-usable-editor median latency before/after in Handoff.

---

## Step-Wide Verification Gate

Run all of the following before marking items complete:

```bash
npm test
npm run typecheck
npm run lint
```

Targeted fast loops:
```bash
npx vitest run tests/priority.test.ts tests/cards.test.ts tests/cards-ui.test.ts tests/review.test.ts tests/schema.test.ts
```

## Handoff

Verification run (2026-12-04): `npm test` ✓ (148 files, 1,417 tests); `npm run typecheck` ✓; `npm run lint` ✓; `npm run check:ios-renderer` ✓. Two devices against a local Worker (`npm run build`, `npm run serve:devices`, `cards.mjs`, `cards-phone.mjs`) ✓. Browser numbers: Chromium (Playwright with the cached build), the real `db`, `liveCards`, `notebookIdsWithCards` and `CardList` bundled with Vite, 10,000 cards in 20 notebooks, median of 9 (7 for mounts).

- [x] PS-102 — Fixed. `mastery()` (`src/lib/priority.ts`) groups live states by card once and appends each concept's recall in place. Tests (`tests/priority.test.ts`): on 600 seeded cards (basic, three-blank clozes, suspended, unanswered prompts, deleted states, a concept outside the course), mastery and card counts equal the previous scan-every-state algorithm for each concept and its parent; `priorities` over 10,000 cards and 9,000 states ✓. Median on that fixture (Node): 1,520.7 ms before, 3.8 ms after.
- [x] PS-103 — Fixed. Dexie version 4 (`src/lib/db.ts`) adds `[kind+deleted+notebookId]` (additive: no data change); `notebookIdsWithCards` (`src/lib/cards.ts`) reads its unique keys for live cards, and the app's store lists its cards (no bridge op added); `CardsView`'s deck picker uses it. Tests (`tests/cards-scale.test.ts`): the same set as the live cards' notebooks through adding, moving, deleting and restoring a card; 20 notebooks from 10,000 cards ✓. Chromium: 126.3 ms reading every card, 0.8 ms from the index (fake-indexeddb in Node shows no gain: it clones keys like rows).
- [x] PS-104 — Fixed. `useCardStates(notebookId)` (`src/components/cards/useCardStates.ts`) reads the deck's states once, then patches only the rows a write touched: the entities table's hooks note changed `cardstate` ids, and when their transaction commits those rows are read back and the map updated (deleted or out-of-deck rows removed), batched per transaction. Every write in the tab passes through them: grading, undo, and sync, which runs in each tab. Inside the iOS app (cards in the app's store) it keeps the store's change events. `CardsView` uses it. Test: with all decks, 10 grades, an undo, a deleted card and a row written straight into the store as a sync pull would, the map and `buildQueue`'s queue and counts equal a fresh read after every step, and the deck was read once ✓. The grade-to-next-card time in a browser wasn't profiled; what a grade costs is now reading its one row.
- [x] PS-106 — Fixed. Browse's list is `CardList` (exported from `src/components/cards/CardsView.tsx`): rows of a fixed height (64 px, 76 px on a coarse pointer), only those in view plus 8 either side mounted, each with `aria-setsize`/`aria-posinset`; the selected card is scrolled into view; a shorter list (a search) clamps the scroll. Found while testing: the scroll handler read the event target inside a state updater (null by then); it reads it first now. Test: with 1,200 cards and a 500 px list, under 40 options mount with the deck's size and positions; selecting card 300 scrolls it into view and renders it; the last card renders; a search to 3 shows positions 1–3; an empty list shows its message ✓. Chromium (mount and lay out): 100 cards 1.2 → 0.5 ms; 10,000 cards 118.7 → 0.4 ms, 40,001 → 78 elements.

[Previous step](26-cards-and-study-correctness.md) · [Next step](28-library-and-notebook-navigation.md)
