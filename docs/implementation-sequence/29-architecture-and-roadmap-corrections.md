# 29 · Architecture and roadmap corrections

Follow the [sequence instructions](README.md). Read the repository [AGENTS.md](../../AGENTS.md) and the assigned rows in [project-issues.csv](../../project-issues.csv) (`PS-019`, `PS-083`) before editing.

## Overview & Sequencing

This is the final backlog-cleanup step (Steps 01–29) before the feature roadmap begins in [Step 30 · Signed-in sync and recovery simulations](30-signed-in-sync-and-recovery-simulations.md). It reconciles two stale documentation claims with the actual implemented codebase so future maintainers and AI agents do not misroute production changes or duplicate shipped features:

- **PS-019** updates [ios/README.md](../../ios/README.md) where the Layout table still describes `PadSync/Notebook/` as *"phase 1: PencilKit scratch canvas"* despite containing the full production native notebook editor, PDF store, section virtualization, handwriting index, ink merge, and reading-position implementation.
- **PS-083** updates [README.md](../../README.md) where the Roadmap still lists *"PDF export"* as unbuilt future work despite both editor (`notebookPdf`) and library (`notebooksPdf`) PDF export entry points being shipped.

**Cross-cutting invariants:**
- **Docs-only scope**: Only edit documentation files (`ios/README.md` and `README.md`), unless verifying a command reveals a broken doc link. Do not change application code here.
- **Ground truth verification**: Every file path, directory, symbol name, and shell command cited in the updated docs must be verified directly against the current checkout before marking either item done.

## Key Files & References

- [ios/README.md](../../ios/README.md) — native iPad/iPhone architecture and layout guide (Layout table at lines 56–68, stale line 63)
- [README.md](../../README.md) — root project overview, architecture, and Roadmap (stale line 169)
- [docs/ios-native-2026-11-21.md](../../docs/ios-native-2026-11-21.md) — original native iOS design document linked from `ios/README.md`
- Native iOS entry points to document accurately in `ios/README.md`:
  - Editor & layout: [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift), [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift), [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift), [ios/PadSync/Notebook/Sections.swift](../../ios/PadSync/Notebook/Sections.swift), [ios/PadSync/Notebook/ZoomFit.swift](../../ios/PadSync/Notebook/ZoomFit.swift)
  - Ink & persistence: [ios/PadSync/Notebook/LiveInk.swift](../../ios/PadSync/Notebook/LiveInk.swift), [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift), [ios/PadSync/Notebook/InkMerge.swift](../../ios/PadSync/Notebook/InkMerge.swift), [ios/PadSync/Notebook/Tools.swift](../../ios/PadSync/Notebook/Tools.swift), [ios/PadSync/Notebook/TextBoxes.swift](../../ios/PadSync/Notebook/TextBoxes.swift)
  - PDF, handwriting & reading: [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift), [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift), [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift), [ios/PadSync/Notebook/ReadingPosition.swift](../../ios/PadSync/Notebook/ReadingPosition.swift), [ios/PadSync/Notebook/Contents.swift](../../ios/PadSync/Notebook/Contents.swift), [ios/PadSync/Notebook/ContentsSheet.swift](../../ios/PadSync/Notebook/ContentsSheet.swift)
  - Storage & sync: [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift), [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift), [ios/PadSync/Store/HLC.swift](../../ios/PadSync/Store/HLC.swift), [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift), [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift)
  - Web bridge & cards: [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift), [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift), [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift)
- PDF export entry points to document accurately in `README.md`:
  - Editor export: [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) (line 135) → [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) (`notebookPdf`, line 10)
  - Library export: [src/components/Library.tsx](../../src/components/Library.tsx) (line 692) → [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) (`notebooksPdf`, line 41)

---

## PS-019 · The native architecture guide describes the notebook as a scratch canvas

**Low · Confirmed · Documentation** — Primary: [ios/README.md](../../ios/README.md) (near line 63)

### Problem & Root Cause

In [ios/README.md](../../ios/README.md) (line 63), the Layout table reads:

```markdown
| `PadSync/Notebook/` | native editor (phase 1: PencilKit scratch canvas) |
```

And the table omits `PadSync/Store/`, `PadSync/Sync/`, `PadSync/Controls/`, `PadSync/Cards/`, and `PadSync/Web/StoreBridge.swift`. In reality, `PadSync/Notebook/` contains 18 production Swift files implementing the full virtualized notebook editor, custom Pencil input (`LiveInk.swift`), stroke encoding/merging (`StrokeCodec.swift`, `InkMerge.swift`), offline PDF storage (`PDFStore.swift`), block/HTML rendering (`BlockRenderer.swift`), Vision handwriting search (`Handwriting.swift`), and reading-position sync (`ReadingPosition.swift`), backed by GRDB SQLite (`PadSync/Store/`) and WebSocket/HTTP sync (`PadSync/Sync/`). Also note line 3 still says *"native (PencilKit)"* — verify whether PencilKit is still used or if custom ink rendering (`LiveInk.swift` + `StrokeCodec.swift`) replaced it, and update line 3 accordingly if inaccurate.

### Affected Callers & Edge Cases

- Maintainers and AI agents reading `ios/README.md` to locate where strokes, PDFs, rendering, or sync are handled on iOS.
- Keep the guide concise and scannable (matching the rest of `ios/README.md`), while making it possible to trace a stroke end-to-end from native input → persistence → sync directly from the table and a brief data-flow note.

### Implementation Plan

1. Inspect `LiveInk.swift`, `NotebookViewController.swift`, `SectionView.swift`, `StrokeCodec.swift`, `AppDatabase.swift`, and `SyncEngine.swift` to verify the exact current stroke input-to-persistence-to-sync flow (and confirm whether line 3's `(PencilKit)` phrasing is still accurate).
2. In [ios/README.md](../../ios/README.md):
   - Replace the stale `(phase 1: PencilKit scratch canvas)` description at line 63 with the actual production responsibilities and key entry points (`NotebookScreen.swift`, `NotebookViewController.swift`, `SectionView.swift`, `Sections.swift`, `LiveInk.swift`, `StrokeCodec.swift`, `InkMerge.swift`, `PDFStore.swift`, `BlockRenderer.swift`, `Handwriting.swift`, `ReadingPosition.swift`).
   - Add table rows for `PadSync/Store/` (`AppDatabase.swift`, `Queries.swift`, `HLC.swift`, `Records.swift`), `PadSync/Sync/` (`SyncEngine.swift`, `SyncSocket.swift`), `PadSync/Web/StoreBridge.swift`, `PadSync/Controls/`, and `PadSync/Cards/` (`CardReminders.swift`).
   - Add a 2–3 line trace note showing how a stroke flows from input (`LiveInk.swift` / `SectionView.swift`) → encoding & merge (`StrokeCodec.swift` / `InkMerge.swift`) → local SQLite (`Store/AppDatabase.swift`) → sync (`Sync/SyncEngine.swift` & `SyncSocket.swift`).

### Verification & Regression Tests

- Walk through the revised [ios/README.md](../../ios/README.md) and confirm:
  1. Every listed path exists on disk under `ios/`.
  2. Following the guide lets you trace a stroke from native Pencil input to SQLite persistence and sync without dead ends.
  3. No stale "phase 1" or "scratch canvas" claims remain.

---

## PS-083 · The roadmap lists PDF export as outstanding despite existing export entry points

**Low · Confirmed · Project documentation** — Primary: [README.md](../../README.md) (near line 169)

### Problem & Root Cause

In [README.md](../../README.md) (line 169), the **Roadmap** section still lists:

```markdown
- Timed tests; PDF export.
```

However, PDF export is already implemented in two shipped entry points:
1. **Editor export**: [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) (line 135) calls `notebookPdf(...)` in [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) (line 10).
2. **Library export**: [src/components/Library.tsx](../../src/components/Library.tsx) (line 692) calls `notebooksPdf(...)` in [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) (line 41).

Listing PDF export as unbuilt future work misleads contributors into re-implementing it or overlooking any actual remaining export scope (such as vector/native export or specific export enhancements).

### Affected Callers & Edge Cases

- Check the other bullets in `README.md` lines 164–170 (Canvas import, `pdf_crop`, `/api/mcp`, timed tests) only for context, keeping edits focused on `PS-083` (PDF export) so we don't make unverified claims about unrelated roadmap items.
- Check whether any export limitations or remaining scope are documented in `docs/implementation-sequence/19-notebook-export-fidelity-and-memory.md` or `docs/implementation-sequence/44-study-exports-and-daily-sessions.md` so the distinction between shipped PDF export and remaining export work is exact.

### Implementation Plan

1. Inspect `src/lib/pdf-export.ts`, `src/components/PrintNotebook.tsx`, `src/components/SidePanel.tsx:135`, and `src/components/Library.tsx:692` to summarize accurately what each shipped export path does.
2. Update [README.md](../../README.md):
   - Document the shipped editor (`src/components/SidePanel.tsx` → `src/lib/pdf-export.ts` `notebookPdf`) and library (`src/components/Library.tsx` → `src/components/PrintNotebook.tsx` `notebooksPdf`) PDF export paths in the appropriate features/architecture section (or inline).
   - Remove the stale unqualified `"PDF export"` claim from line 169 of the **Roadmap**, replacing it only with whatever specific export scope actually remains unshipped (or leaving `"Timed tests."` if no general PDF export work remains).

### Verification & Regression Tests

- Follow every relative path and symbol mentioned in [README.md](../../README.md) and confirm both export entry points (`notebookPdf` and `notebooksPdf`) exist at the linked paths and that outstanding roadmap items are clearly distinguishable from shipped export functionality.

---

## Step-Wide Verification Gate

Verify all links and paths referenced in `ios/README.md` and `README.md` exist on disk, and run a clean check:

```bash
git diff -- ios/README.md README.md
npm run lint
```

## Handoff

Verification (2026-12-04): every path and Swift file named in `ios/README.md` checked to exist under `ios/` (script over the backticked names: none missing); the symbols in the stroke trace (`canvasViewDrawingDidChange`, `saveInk`, `StrokeCodec.data`, `AppDatabase.save`, `requestEditSync`, `InkMerge.plan`) checked by grep; `npm run lint` ✓.

- [x] PS-019 — Fixed (`ios/README.md`). PencilKit is still the canvas (one `PKCanvasView` per section; `LiveInk.swift` only streams points while drawing), so the intro now says so and adds the native store and sync. The `PadSync/Notebook/` row lists the editor's real files and roles; rows added for `Store/`, `Sync/`, `Web/StoreBridge.swift`, `Controls/`, `Cards/`, the share extension, widget, `Shared/` and `PadSyncTests/`; a stroke's path from canvas to SQLite to sync (and back through `InkMerge`) is traced. No "phase 1" or "scratch canvas" left.
- [x] PS-083 — Fixed (`README.md`). Architecture now describes shipped PDF export: the side panel (`SidePanel.tsx` → `sectionsPdf`) and library (`Library.tsx` → `notebooksPdf`), both in `PrintNotebook.tsx` rendering sections off screen into `buildPdf` (`src/lib/pdf-export.ts`); raster pages, with printable study packets planned in step 44. The roadmap line is now "Timed tests." The prompt's `notebookPdf` is no longer called anywhere (the side panel moved to `sectionsPdf` in step 19), so the README names the paths actually used.

[Previous step](28-library-and-notebook-navigation.md) · [Next step](30-signed-in-sync-and-recovery-simulations.md)
