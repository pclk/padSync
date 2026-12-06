# 28 · Library and notebook navigation

Follow the [sequence instructions](README.md). Read the repository [AGENTS.md](../../AGENTS.md) and the assigned rows in [project-issues.csv](../../project-issues.csv) (`PS-094`, `PS-105`, `PS-101`, `PS-107`, `PS-108`, `PS-109`) before editing.

## Overview & Sequencing

This step addresses library startup/return latency, long-notebook open latency, HTML render cache thrashing, and two guest/navigation UX issues:

- **PS-094** stops the Library's page-count query from deserializing every section body across the entire database.
- **PS-105** stops `lastEditedTimes()` from walking thousands of newer `cardstate` / `presence` rows when computing notebook timestamps.
- **PS-101** replaces the all-or-nothing `rendered.clear()` cliff in `renderHtmlBody()` (`src/lib/html-page.ts`) with bounded selective eviction backed by hit-rate measurements.
- **PS-107** windows offscreen `SectionView` mounts and their `useLiveQuery` child subscriptions when opening long notebooks (`NotebookEditor.tsx`).
- **PS-108** fixes the fixed `GuestBanner` covering the center of the Library sidebar's Settings link.
- **PS-109** evaluates and resolves whether returning from Settings resets the Library's search query and sort order (a `Risk` item requiring a clear product decision).

**Cross-cutting invariants & sequencing:**
- **Dexie index coordination**: [Step 27 · Cards and priority performance](27-cards-and-priority-performance.md) (`PS-103`) introduces `[kind+deleted+notebookId]` in `src/lib/db.ts`. Reuse that same index here for `PS-094`, and check if a single Dexie schema version bump can cover any index needed for `PS-105` as well (keeping migrations minimal and additive).
- **Whole-notebook exports before windowing**: Before windowing `SectionView` in `PS-107`, verify how `notebookPdf` ([src/lib/pdf-export.ts](../../src/lib/pdf-export.ts)) and `PrintNotebook` ([src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx)) access section DOM (`sectionEl(id)`). If `notebookPdf` expects every section to be mounted in the live DOM, ensure page-independent export coverage (or on-demand/offscreen rendering of unmounted sections) is in place so windowing never produces blank or truncated PDF exports!
- **Next.js 16**: `Library.tsx`, `SettingsView.tsx`, `NotebookEditor.tsx`, and `ClientOnly.tsx` use App Router client navigation (`next/link`, `useRouter`, `useSearchParams`). Consult `node_modules/next/dist/docs/` before changing routing or URL state patterns.

## Key Files & References

- [src/components/Library.tsx](../../src/components/Library.tsx) — `query`/`sort` state (lines 93–94), `counts` live query (lines 216–221), `edited` live query (line 227)
- [src/components/LibraryNav.tsx](../../src/components/LibraryNav.tsx) — bottom-left Settings `<Link href="/settings">` (lines 144–146)
- [src/components/SettingsView.tsx](../../src/components/SettingsView.tsx) — explicit `<Link href="/">Library</Link>` return link (line 95)
- [src/components/ClientOnly.tsx](../../src/components/ClientOnly.tsx) — `GuestBanner` fixed at `bottom-3 left-3 z-50` (lines 65–76)
- [src/lib/store.ts](../../src/lib/store.ts) — `lastEditedTimes()` (lines 237–250), `liveSections`, `liveChildren`
- [src/lib/db.ts](../../src/lib/db.ts) — Dexie `PadDB` schema and indexes
- [src/lib/html-page.ts](../../src/lib/html-page.ts) — `renderHtmlBody()` and `rendered` cache (lines 171–186)
- [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) — section column mapping all `<SectionView>` instances (lines 1282–1320)
- [src/components/SectionView.tsx](../../src/components/SectionView.tsx) — per-section `useLiveQuery` calls for `strokes`, `textboxes`, `images` (lines 52–54) and `controller.registerSection` (line 93)
- [src/components/SectionContent.tsx](../../src/components/SectionContent.tsx) — `HtmlColumn` calling `renderHtmlBody`
- [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) & [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) — editor and library PDF export entry points
- Existing tests: [tests/notebook-last-edited.test.ts](../../tests/notebook-last-edited.test.ts), [tests/html-page.test.ts](../../tests/html-page.test.ts), [tests/notebook-viewport.test.ts](../../tests/notebook-viewport.test.ts), [tests/library-polish.test.ts](../../tests/library-polish.test.ts), [tests/guest.test.ts](../../tests/guest.test.ts)
- Related docs: [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md)

---

## PS-094 · Page counts deserialize full section bodies across the library

**Low · Confirmed · Web library performance** — Primary: [src/components/Library.tsx](../../src/components/Library.tsx) (near line 217)

### Problem & Root Cause

In [src/components/Library.tsx](../../src/components/Library.tsx) (lines 216–221):

```ts
const counts = useLiveQuery(async () => {
  const secs = await db.entities.where("kind").equals("section").filter((s) => !s.deleted).toArray();
  const m = new Map<string, number>();
  secs.forEach((s) => m.set(s.notebookId, (m.get(s.notebookId) ?? 0) + 1));
  return m;
}, []);
```

Calling `.toArray()` on `db.entities.where("kind").equals("section")` deserializes every section entity across every notebook — including 50 KB+ `data.html.body` strings, `blocks`, and `solutions` — solely to count how many live sections belong to each `notebookId`. In Chromium benchmarks:
- Counting 300 live sections took **4.2 ms** with empty bodies vs. **18.8 ms** with 50 KB bodies (medians of 9 warm samples).
- Across 11 warm returns to a library with 200 notebooks and 499 sections, median click-to-populated-library time was **219 ms** with 50 KB bodies vs. **106 ms** with 1 KB bodies.

### Affected Callers & Edge Cases

- **Key-only index read**: With the `[kind+deleted+notebookId]` compound index on `db.entities` (introduced in `PS-103` or here in `src/lib/db.ts`):
  ```ts
  const keys = await db.entities
    .where("[kind+deleted+notebookId]")
    .between(["section", 0, Dexie.minKey], ["section", 0, Dexie.maxKey])
    .keys();
  ```
  `keys()` reads **only the index keys** (`["section", 0, notebookId]`) via an IDB key cursor — zero entity value deserialization, O(sections) tiny tuples instead of megabytes of HTML!
- **Orphaned sections check**: Verify whether `Library.tsx` counts orphaned sections (`section.data.orphaned`) today. Current line 217 only checks `!s.deleted` (it does NOT filter `orphaned`), so key-only counting on `["section", 0, notebookId]` matches current semantics exactly.
- **Create / delete / restore**: Because `useLiveQuery` tracks the `[kind+deleted+notebookId]` range query, creating a section, soft-deleting (`deleted: 1`), or restoring (`deleted: 0`) updates counts reactively.

### Implementation Plan

1. Ensure `[kind+deleted+notebookId]` exists in [src/lib/db.ts](../../src/lib/db.ts) (shared with `PS-103`).
2. Add a helper `sectionCountsByNotebook(): Promise<Map<string, number>>` in [src/lib/store.ts](../../src/lib/store.ts) using `.where("[kind+deleted+notebookId]").between(["section", 0, Dexie.minKey], ["section", 0, Dexie.maxKey]).keys()` and tallying `k[2]`.
3. Replace the inline `db.entities.where("kind").equals("section")...toArray()` query in [src/components/Library.tsx](../../src/components/Library.tsx) (lines 216–221) with `useLiveQuery(sectionCountsByNotebook, [])`.

### Verification & Regression Tests

- Add tests in [tests/library-polish.test.ts](../../tests/library-polish.test.ts) (or a new `tests/library-counts.test.ts`):
  - Verify `sectionCountsByNotebook()` returns exact counts across create, soft-delete, restore, and multi-notebook fixtures.
  - Benchmark 300 sections with 50 KB HTML bodies vs. empty bodies; verify latency is independent of body size and compare heap/latency before and after in Handoff.

---

## PS-105 · Finding the last notebook edit walks newer review states

**Low · Confirmed · Web library performance** — Primary: [src/lib/store.ts](../../src/lib/store.ts) (near line 245)

### Problem & Root Cause

In [src/lib/store.ts](../../src/lib/store.ts) (lines 237–250), `lastEditedTimes()` queries `[notebookId+hlc]` in reverse and filters out `presence` and `cardstate` in JavaScript:

```ts
const newest = await db.entities
  .where("[notebookId+hlc]")
  .between([nb.id, Dexie.minKey], [nb.id, Dexie.maxKey])
  .reverse()
  .filter((e) => e.kind !== "presence" && e.kind !== "cardstate")
  .first();
```

Because `cardstate` rows carry the notebook's `notebookId` and get a fresh `hlc` on every card review, extensive reviewing places thousands of `cardstate` rows at the top of `[notebookId+hlc]`. Every library open walks past all of them one by one. In the CSV benchmark with 0, 100, 1,000, and 5,000 newer review states, median lookup times grew linearly: **0.3 ms → 1.7 ms → 13.6 ms → 64.7 ms** (visiting 5,002 candidates in the 5,000-state fixture; warm library return rose from 62 ms to 115 ms).

### Affected Callers & Edge Cases

- **Callers**: `Library.tsx:227` (`const edited = useLiveQuery(() => lastEditedTimes(), []);`) and [tests/notebook-last-edited.test.ts](../../tests/notebook-last-edited.test.ts).
- **Eligible vs. excluded kinds**:
  - Excluded: `"presence"`, `"cardstate"` (check `EntityKind` in `src/lib/types.ts` to verify all entity kinds that live under a `notebookId` — e.g. `"notebook"`, `"section"`, `"stroke"`, `"textbox"`, `"image"`, `"card"`, `"study"`, etc.).
  - Note that `deleted: 1` rows (deletes and erases) **do** count because they restamp `hlc`, and remote rows keep the writer's `hlc` (so `hlcWall(newest.hlc)` reflects when the edit happened, not when it arrived).
- **Two clean architectural options** (choose the cleaner one and verify against `tests/notebook-last-edited.test.ts`):
  - **Option A (Composite index `[notebookId+kind+hlc]`)**: Add `[notebookId+kind+hlc]` to `db.entities` in `src/lib/db.ts`. For each notebook, run `Promise.all` of `.where("[notebookId+kind+hlc]").between([nb.id, kind, Dexie.minKey], [nb.id, kind, Dexie.maxKey]).reverse().first()` (or `.last()` / key-only `.reverse().limit(1).keys()` — **zero value deserialization!**) across the small fixed list of content kinds (`["notebook", "section", "stroke", "textbox", "image", "card"]` — verify exact eligible kinds vs `e.kind !== "presence" && e.kind !== "cardstate"`!) and take the max `hlcWall(hlc)`. Using `.keys()` reads **at most 1 index key per kind per notebook** regardless of how many `cardstate` or `presence` rows exist!
  - **Option B (Transactional content-edit clock)**: Maintain a per-notebook `lastEditHlc` in `db.meta` on every `putEntities` / remote pull for eligible kinds. Requires careful backfill migration and ensuring every write path (`putEntities`, `sync.ts`, `native-store.ts`, `cards.ts`) updates it — Option A with `[notebookId+kind+hlc]` + `.keys()` is automatic, zero-maintenance, and immune to drift on remote pulls or direct `db.entities.put`!

### Implementation Plan

1. Inspect `EntityKind` in `src/lib/types.ts` to list every eligible kind (everything except `"presence"` and `"cardstate"`).
2. Add `[notebookId+kind+hlc]` to `db.entities` in [src/lib/db.ts](../../src/lib/db.ts) (in the same `version(4)` migration as `[kind+deleted+notebookId]`).
3. Update `lastEditedTimes()` in [src/lib/store.ts](../../src/lib/store.ts) to query `[notebookId+kind+hlc]` per eligible kind using `.reverse().limit(1).keys()` (key-only!) and pick the maximum `hlcWall(hlc)` (falling back to `nb.data.createdAt`).

### Verification & Regression Tests

- Expand [tests/notebook-last-edited.test.ts](../../tests/notebook-last-edited.test.ts):
  - Verify identical timestamps across creates, soft-deletions, restores, HLC ties, remote edits, and every entity kind; confirm `"presence"` and `"cardstate"` remain excluded.
  - Repeat the 5,000-newer-review-states benchmark and assert O(1) candidate visits and < 2 ms lookup time; record before/after medians in Handoff.

---

## PS-101 · The HTML render cache clears all bodies when the page count exceeds its limit

**Low · Confirmed · HTML rendering performance** — Primary: [src/lib/html-page.ts](../../src/lib/html-page.ts) (near line 183)

### Problem & Root Cause

In [src/lib/html-page.ts](../../src/lib/html-page.ts) (lines 171–186):

```ts
const rendered = new Map<string, string>();
export function renderHtmlBody(body: string): string {
  const hit = rendered.get(body);
  if (hit !== undefined) return hit;
  ...
  if (rendered.size > 200) rendered.clear();
  rendered.set(body, out);
  return out;
}
```

When a notebook has more than 200 distinct HTML sections (e.g., 202 or 300 sections), rendering section #201 calls `rendered.clear()`, wiping all 200 previously cached sections. On the very next warm reopen or backward scroll, sections #1–200 all miss the cache and trigger full DOMPurify sanitization + KaTeX math typesetting again. In Chromium benchmarks:
- At 200 sections: 4 incidental template parses per warm reopen.
- At 202 sections: **206** parses per warm reopen.
- At 300 sections: **304** parses on every warm reopen (268 ms cold vs. 265 ms warm — 0% cache benefit!).

### Affected Callers & Edge Cases

- **Callers**: [src/components/SectionContent.tsx](../../src/components/SectionContent.tsx) (`HtmlColumn`) and [tests/html-page.test.ts](../../tests/html-page.test.ts).
- **Interaction with `PS-107` (windowed sections)**: Once `PS-107` mounts only visible sections + buffer, a user scrolling forward and backward through a 300-section notebook visits a working set of ~10–30 sections at a time, plus occasional jumps via the table of contents. With **bounded LRU eviction** (and a sensible entry + byte budget, e.g. max 256–400 entries or ~10–15 MB of cached HTML), recently visited sections stay hot while total retained heap stays strictly bounded.
- **Measurement first**: Per the CSV verification guidance, instrument hit/miss counts during forward+backward navigation in a 300-section notebook before and after changing the policy, and verify rendered HTML output fidelity (all concepts and math sentinels survive identically).

### Implementation Plan

1. In [src/lib/html-page.ts](../../src/lib/html-page.ts) (lines 171–186):
   - Replace `if (rendered.size > 200) rendered.clear()` with bounded LRU eviction:
     - On cache hit: refresh recency (`rendered.delete(body); rendered.set(body, hit);`).
     - On cache miss: insert `rendered.set(body, out)` and track approximate character/byte size (`totalChars += body.length + out.length`); while `rendered.size > MAX_HTML_CACHE_ENTRIES || totalChars > MAX_HTML_CACHE_CHARS` (keep at least 1 entry), evict the oldest entry (`rendered.keys().next().value`) and subtract its size.
   - Choose limits that comfortably cover a typical long notebook working set without unbounded heap growth (e.g., `MAX_HTML_CACHE_ENTRIES = 350`, `MAX_HTML_CACHE_CHARS = 12_000_000`, or validate optimal cap via the benchmark).
   - Export a lightweight test/debug stats or reset helper if helpful for deterministic hit-rate tests.

### Verification & Regression Tests

- Add tests in [tests/html-page.test.ts](../../tests/html-page.test.ts):
  - **202+ section thrashing regression**: Render 250 distinct math-rich bodies, then revisit the last 50 (simulating backward scroll) and assert **100% cache hits** (0 re-parses).
  - **LRU order & byte bound**: Verify hot entries accessed repeatedly survive eviction while cold entries are evicted one-by-one, and verify total retained characters stay within the cap.
  - **Output fidelity**: Confirm all `<section data-concept>`, `data-math`, and KaTeX spans match one-shot rendering identically.
  - Record forward/backward navigation hit rates, frame durations, and retained heap before/after in Handoff.

---

## PS-107 · Opening a notebook mounts offscreen sections and starts their data queries

**Medium · Confirmed · Web notebook navigation** — Primary: [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) (near line 1293)

### Problem & Root Cause

In [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) (lines 1284–1313), the notebook column renders a full `<SectionView>` for **every** section in the notebook at once:

```tsx
{(items ?? sections.map(...)).map((it) =>
  it.type !== "section" ? <RunBar ... /> : <SectionView key={it.section.id} section={it.section} ... />
)}
```

Each mounted `<SectionView>` ([src/components/SectionView.tsx](../../src/components/SectionView.tsx), lines 52–54) immediately starts **three** IndexedDB `useLiveQuery` subscriptions (`strokes`, `textboxes`, `images`), mounts its DOM (`HtmlColumn` / `Blocks` / `PdfBackground` / `ResizeObserver`), and registers with `InkController`. In the CSV benchmark on a 300-section notebook (1 KB HTML bodies):
- Warm opens issued **601 IndexedDB requests** (vs. **7** at 3 sections).
- Mounted **~22,700 DOM elements**.
- Median click-to-full-content+2-frames was **210 ms** (vs. **64 ms** at 3 sections).

### Affected Callers & Edge Cases

Before implementing windowing, audit and preserve every feature in `NotebookEditor.tsx` that touches sections:
1. **Whole-notebook PDF export (`notebookPdf`)**: [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) line 135 calls `notebookPdf(p.sections, p.sectionEl, ...)` where `sectionEl(id)` looks up the mounted DOM element registered via `registerEl`. If offscreen sections are unmounted placeholders, `notebookPdf` MUST NOT skip or blank them — either render unmounted sections via `PrintNotebook` / offscreen container during export, or temporarily mount/render them page-by-page without inflating live editor DOM. **Land export coverage for windowed notebooks first!**
2. **Deep links & jumping to distant sections**: Table of contents, `?section=<id>`, iPad follow mode (`ipadNow`), search jump, and `scrollIntoView` must jump smoothly to any section — including unmounted ones — by keeping a placeholder wrapper with known/cached height (`section.data.minHeight` or last measured height in a `Map<string, number>`) and mounting the `<SectionView>` as soon as it enters the viewport + buffer (or explicitly pinning the target section ID while scrolling to it).
3. **Scroll restoration & geometry stability**: Store measured section heights (`Map<sectionId, number>`) as sections mount and resize so scrolling back up or restoring scroll position does not jump. Keep `wrapRef` / `pinchRef` geometry and `zoom` scaling (`perSection` vs. single-transform mode at line 1282–1283) accurate.
4. **Active ink / lasso / text editing / crop**: Never unmount a section while it has an active `selection`, `cropping`, `editingText`, or active pointer gesture (`controller`). Always include any section with active interaction in the mounted set.
5. **Keyboard search (`Ctrl/Cmd+F`) & in-app search**: Document any browser `Cmd+F` tradeoff or ensure in-app search / TOC works across all `sections` data (which is already loaded in `NotebookEditor`).
6. **Collapsed runs (`RunBar`)**: Preserve `questionsOnly` collapsed-run behavior (`items` at line 1284).

### Implementation Plan

1. **Ensure page-independent PDF export**: Audit [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) and [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx); make sure exporting a notebook with unmounted offscreen sections still renders every section accurately (e.g., falling back to offscreen rendering when `sectionEl(id)` is undefined or unmounted), and add a regression test for exporting a multi-section notebook when offscreen sections are virtualized.
2. **Add viewport windowing in [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx)**:
   - Maintain a `heightsRef = useRef(new Map<string, number>())` caching each section's last measured height (defaulting to `section.data.minHeight`).
   - Use an `IntersectionObserver` (with generous `rootMargin`, e.g. `"1200px 0px"` or ~2 viewport heights above and below) observing lightweight placeholder `<div data-section-slot={id} style={{ minHeight: cachedHeight }} />` wrappers for each section (or compute the visible index range from scroll position + cached heights).
   - Mount `<SectionView>` (which starts its `strokes`/`textboxes`/`images` `useLiveQuery` calls) **only** when the section is inside the active window, or is pinned (e.g., initial deep-link target, `ipadHere`, active `selection`/`cropping`/`editingText`, or `sentPart`).
   - Keep `registerEl` registering the slot/section wrapper so jump-to-section always has an element to scroll to, and trigger mounting of the target section immediately when jumping.

### Verification & Regression Tests

- Add tests in [tests/notebook-viewport.test.ts](../../tests/notebook-viewport.test.ts):
  - Verify opening a 300-section notebook mounts only the visible sections + buffer (not all 300) and issues O(visible) `liveChildren` IndexedDB queries instead of 600+.
  - Verify jumping to section #250 mounts section #250 and its neighbors, preserves scroll position, and keeps active ink/text/selection sections mounted.
  - Verify whole-notebook PDF export still includes sections outside the mounted viewport window.
- Chromium benchmark: Measure (a) time to first visible editable page & input response, (b) IndexedDB request count, and (c) mounted DOM elements on the 300-section fixture before/after, and record in Handoff.

---

## PS-108 · Guest banner covers the center of the Settings link

**Low · Confirmed · Guest library navigation** — Primary: [src/components/ClientOnly.tsx](../../src/components/ClientOnly.tsx) (near line 69)

### Problem & Root Cause

In [src/components/ClientOnly.tsx](../../src/components/ClientOnly.tsx) (lines 65–76), `GuestBanner` is rendered as a fixed pill in the bottom-left corner:

```tsx
<div role="status" data-guest-banner className="fixed bottom-3 left-3 z-50 flex items-center gap-2 rounded-full bg-amber-100/95 py-1 pl-3 pr-1 text-xs font-medium text-amber-900 shadow-lift">
```

Meanwhile, in [src/components/LibraryNav.tsx](../../src/components/LibraryNav.tsx) (lines 144–146), the Library's **Settings** `<Link href="/settings">` is pinned to the very bottom-left of the sidebar (`<div className="mt-auto border-t border-slate-100 pt-3">`). At `1280 × 800`, `GuestBanner` sits directly over the center of the Settings link; clicking the center of Settings hits `GuestBanner` instead of navigating to `/settings`.

### Affected Callers & Edge Cases

- `GuestBanner` appears on **every** view in `ClientOnly.tsx` (`library`, `notebook`, `settings`, `cards`, `sources`, etc.), so moving or reserving space must not obstruct bottom-left controls on other views either (e.g., notebook tool rail, cards footer, or mobile bottom bars).
- Check desktop widths (`1024px`, `1280px`, `1440px`), browser zoom (`100%`, `125%`, `150%`), and narrow/mobile drawer (`navOpen` in `Library.tsx`).
- Ensure the `Leave` button inside `GuestBanner` remains fully clickable and accessible.

### Implementation Plan

Choose the cleanest non-overlapping layout (or combine both):
1. **Option 1 (Reserve bottom padding in `LibraryNav` when guest mode is active)**: Add `pb-14` (or `mb-12`) to the bottom section of `LibraryNav.tsx` when `isGuest()` is true so the Settings link sits cleanly above `GuestBanner` at every desktop height and zoom level.
2. **Option 2 (Reposition `GuestBanner` outside the sidebar hit area)**: Position `GuestBanner` at `bottom-3 right-3` (checking `SyncDebugOverlay` / `UpdatePrompt` / `CourseNotices` / `ChatPanel` composer so nothing collides!) or as a slim non-overlapping top/bottom bar in normal document flow.
3. Verify with `elementFromPoint(centerX, centerY)` on `[href="/settings"]` and on `[data-guest-banner] button` across multiple viewport sizes and zoom levels.

### Verification & Regression Tests

- Add a test in [tests/guest.test.ts](../../tests/guest.test.ts) or a Chromium/Playwright hit-test check:
  - In guest mode at `1280 × 800`, `1024 × 768`, and `150%` zoom, assert `document.elementFromPoint(cx, cy)` at the exact bounding-box center of the Library's Settings link resolves to the Settings `<a href="/settings">` (or a descendant), clicking it navigates to `/settings`, and clicking `Leave` on `GuestBanner` remains unobstructed.

---

## PS-109 · Returning from Settings resets the library search and sort

**Low · Risk · Library navigation state** — Primary: [src/components/Library.tsx](../../src/components/Library.tsx) (near line 93)

### Problem & Root Cause

In [src/components/Library.tsx](../../src/components/Library.tsx) (lines 93–95 & 156):

```ts
const [query, setQuery] = useState("");
const [sort, setSort] = useState<LibrarySort>("recent");
const [view, setViewState] = useState<View>(() => (readLocal(VIEW_KEY) === "list" ? "list" : "grid"));
...
const [folder, setFolderState] = useState(() => readStore(FOLDER_KEY) ?? "");
```

Notice the inconsistency: `view` is persisted in `localStorage` (`VIEW_KEY`) and `folder` is persisted in `sessionStorage` (`FOLDER_KEY`), whereas `query` and `sort` live only in component state. Navigating to `/settings` and clicking the explicit `<Link href="/">Library</Link>` in [src/components/SettingsView.tsx](../../src/components/SettingsView.tsx) (line 95) — or using browser Back — remounts `Library` and resets `query` to `""` and `sort` to `"recent"`.

### Affected Callers & Edge Cases

- **Product decision (Risk status)**: Per [sequence instructions](README.md), this is a `Risk` item. Decide and record the intended UX explicitly:
  - **Recommended behavior**: Persist `sort` in `localStorage` (like `view`, since sort preference is durable) and persist `query` in `sessionStorage` (like `folder`, so returning from Settings or a notebook within the same tab session restores the active filter, while opening a brand-new tab/session starts with an empty search, and clicking the clear button or switching folders — `Library.tsx:164` already calls `setQuery("")` on `setFolder` — intentionally clears it).
  - Verify whether `SettingsView.tsx:95` (`<Link href="/">Library</Link>`) and browser Back behave consistently, and ensure the search input's clear action / Escape key clears stored `query` immediately.

### Implementation Plan

1. Record the product decision in Handoff (why `sort` persists in `localStorage` and `query` in `sessionStorage`, matching `VIEW_KEY` and `FOLDER_KEY`).
2. In [src/components/Library.tsx](../../src/components/Library.tsx):
   - Add `SORT_KEY` (`localStorage`, validated against valid `LibrarySort` values, defaulting to `"recent"`) and `QUERY_KEY` (`sessionStorage`, defaulting to `""`).
   - Initialize `sort` from `readLocal(SORT_KEY)` and `query` from `readStore(QUERY_KEY) ?? ""`.
   - Persist updates whenever `setSort` or `setQuery` is called (including `setFolder` clearing `query` to `""`).

### Verification & Regression Tests

- Add tests in [tests/library-polish.test.ts](../../tests/library-polish.test.ts):
  - Enter a search query and change sort to `"Title A–Z"`, unmount and remount `Library` (simulating `/settings` → `<Link href="/">Library</Link>` and browser Back); assert query and sort are restored.
  - Clear the query explicitly (and switch folders) and verify `sessionStorage` is cleared.
  - Verify a fresh session (empty `sessionStorage`) starts with an empty search query while preserving the user's chosen `sort`.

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
npx vitest run tests/notebook-last-edited.test.ts tests/html-page.test.ts tests/notebook-viewport.test.ts tests/library-polish.test.ts tests/guest.test.ts tests/schema.test.ts
```

## Handoff

Verification run (2026-12-04): `npm test` ✓ (150 files, 1,434 tests); `npm run typecheck` ✓; `npm run lint` ✓; `npm run check:ios-renderer` ✓ (rebuilt). Two devices against a local Worker (`npm run build`, `npm run serve:devices`, then `check.mjs` ×3, `live.mjs` ×3, `ink.mjs`, `subagents.mjs`, `cards.mjs`, `cards-phone.mjs`) ✓. Browser numbers: Chromium (Playwright) on the static export in guest mode, the change against a build of the previous commit, same fixture.

- [x] PS-094 — Fixed. `sectionCountsByNotebook()` (`src/lib/store.ts`) counts live sections from the keys of step 27's `[kind+deleted+notebookId]` index; `Library.tsx` uses it. Test (`tests/notebook-last-edited.test.ts`): equal to counting rows across adds, a delete and a restore ✓. Chromium, 3,000 sections of 1 KB HTML: reading the rows 38.1 ms, the index's key cursor 8.3 ms (median of 9). Node's fake-indexeddb shows no gain (it clones keys like rows), as in step 27.
- [x] PS-105 — Fixed. Dexie version 5 (`src/lib/db.ts`, additive) adds `[notebookId+kind+hlc]`; `lastEditedTimes()` reads the newest key of each edit kind (every kind but `presence` and `cardstate`, checked exhaustive by the type) and takes the latest, reading no rows. Test: a stroke followed by 1,000 newer card states and a presence row still reports the stroke's time; a newer card then wins ✓. 20 notebooks with 100 sections and 1,000 newer reviews each (Node): 4,102.7 ms → 4.7 ms, same results.
- [x] PS-101 — Fixed. `renderHtmlBody()` (`src/lib/html-page.ts`) keeps an LRU of up to 350 pages and 12 M characters (input + output), forgetting the oldest one at a time; `htmlCacheStats` / `clearHtmlCache` for tests. Tests (`tests/html-page.test.ts`): 250 maths pages then back over the last 50: 50 hits, 0 re-renders (the old cache cleared at 201); a page in constant use survives while the oldest goes; ~2 MB pages stay under the character cap; cached output equals a first render ✓. Frame times and heap in a browser weren't profiled.
- [ ] PS-107 — Fixed in Chromium; **pending: Safari / a real iPad**. Every section keeps a slot (`src/components/SectionSlot.tsx`) at its last measured height (notebook units, so zoom doesn't invalidate it; a never-measured page is guessed at the median measured height); only slots within 1,600 px of the screen (an `IntersectionObserver` in `NotebookEditor.tsx`), plus pinned pages and a neighbour either side (current page, selection, crop, the side panel's page, the iPad's page; `src/lib/section-window.ts`) mount a `SectionView` and its queries. A page mounting again is held at its known height until it measures in (else a follow aimed meanwhile lands short). Nothing unmounts mid-stroke or while a text box is edited. `els` now holds slots (geometry: follow, presence, restore, jumps); `sectionEls` holds mounted sections (copy image, lasso circle, side panel). The chat's whole-notebook renders draw unmounted pages off screen (`withOffscreenSection` in `PrintNotebook.tsx`, used by `addRenders`); PDF export already rendered off screen. Two problems the device checks found and fixed: the open-time place restore kept snapping a following Mac back as sections mounted (a follow now ends the restore), and the remount growth above. The harness addresses sections by slot (`scripts/two-device/check.mjs`, `devices.mjs`). Tests (`tests/section-window.test.ts`): mount set, pins and neighbours, initial window, slot placeholder/measurement/remount hold, off-screen chat renders ✓. Chromium, 300 sections of 1 KB HTML, three warm opens: before 300 sections mounted, 4,403 elements, 1,506 IndexedDB requests, 61–83 ms long tasks; after 6 mounted, 1,763 elements, 624 requests, 0 ms long tasks. First page plus two frames ~830 ms both (dominated by page load in this setup). Jump to section 250: mounted, steady; scrolling back up 20 steps: 0 px drift; reload restores the place. Pending: on Safari (no scroll anchoring) `SectionSlot` keeps the page still itself when a slot above the screen resizes — only Chromium was run; check on the iPad. Follow-up outside this item: the remaining ~600 requests are the chat's `gatherSections` (two per section on every section change, `src/lib/ask-bundle.ts`).
- [x] PS-108 — Fixed. In guest mode the sidebar's Settings row gets bottom padding (`LibraryNav.tsx`) so it sits above the banner. Chromium hit test at the Settings link's centre and the banner's Leave button, at 1280×800, 1024×768, 1280×800 at 150% and 1440×900 at 125%: before, the banner took the click at every size; after, Settings and Leave are both hit ✓.
- [x] PS-109 — Decided and fixed. The sort is a lasting preference, kept in localStorage like the grid/list view; the search lasts the tab, kept in sessionStorage like the open folder, and clearing it or opening a folder forgets it (`Library.tsx`; a bad stored sort falls back to Recently edited). Tests (`tests/library-state.test.ts`, React in jsdom): search and Title A–Z survive an unmount/remount; clearing the search empties storage and keeps the sort; a new session starts with no search and the saved sort ✓.

[Previous step](27-cards-and-priority-performance.md) · [Next step](29-architecture-and-roadmap-corrections.md)
