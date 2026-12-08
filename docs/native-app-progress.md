# Native app: progress

Tracks the work orders of docs/native-app-plan.md as they land on the `native-app` branch. Each
entry: what landed, how it was checked, what's left. Device-only checks (physical iPad/iPhone,
Pencil, camera) are listed at the end as pending for the owner.

Checks on every slice: `swift test` in `ios/Packages/PadModel` (golden fixtures against the
TypeScript) and `ios/Packages/PadData` (store and sync), the app's unit and UI tests on the iPad
and iPhone simulators, the web suite (`npx vitest run`), `npx tsc`, `npm run check:golden`,
`check:ported`, `check:ios-renderer`.

## State by step (2026-12-08)

| Step | State | Notes |
| --- | --- | --- |
| 0.3 Golden fixtures | done | `tests/golden/*.golden.ts` → `ios/Packages/PadModel/Tests/PadModelTests/Golden` (FSRS, library, cards, Today, EPUB, exam, remote, chat, bundle, citations) |
| 0.6 Contract corpus | done | `Golden/contract.json`, read by the web, the Worker and the iOS store. Sync-protocol scenarios stay in the three-store harness |
| 0.7 Compatibility manifests | done | `docs/native-app-compat.md`; `ios/Packages/PORTED.json` + `npm run check:ported` |
| 0.8 Platform spike | done | App Groups provision on the free team; both extensions install (baselines). Still for a person: "Open in padSync" from Files, the GitHub sheet, how the 3-app limit counts |
| 0.9 Renderer spike | done | D1 (c) canonical artifacts, D3 SwiftMath pinned, D4 no new Markdown dependency, signed from the iPad Pro's numbers |
| 1.1–1.6 Core packages, sync, phone kind, legacy migration | done | `PadModel`, `PadData` (`swift test`, 70 tests); session/store epoch; `device.phone`; `LegacyMigration` (the recovery-only reader) |
| 2.1–2.4 Native sign-in | done | PKCE, revocable native sessions, Session-Token transport; the Mac lists and signs out devices |
| 3.x Ports | done | Bundle, study file, FSRS-7, remote, Today, library, EPUB, exam policy, settings merge, pack reader |
| 4.0 Reveals keep geometry | done | Web: cards over the page |
| 4.1 Layout spec, font inventory | superseded by D1 (c) | Pages with ink always draw their artifact (the producer's own fonts, embedded in the PDF), so no device's fonts need to match another's |
| 4.2–4.4 Revisions, artifacts, action layer | done | Mac producer, Worker storage, iPad tiles, tap regions, backfill; the web draws another engine's artifact |
| 4.5 Native page layout | done (fallback) | For pages with no artifact yet; its layout becomes the artifact at first ink |
| 4.6 Parity gate in CI | superseded by D1 (c) | Line geometry holds by construction for every page drawn from an artifact; `scripts/two-device/artifacts.mjs` and `mac-artifacts.mjs` check the cross-device case. Native layout never claims parity |
| 4.7 Pipeline semantic tree | done | `bridge/page-tree.ts`: pages are built as a tree (quotes, clips, claims with every source, problems and their solution's origin, folds, columns, figures, the concept map); the HTML is derived from it byte for byte (109 renders compared, a fixture reaching every branch), so is the AI's text and each section's `html.semantic`. Used by the AI bundle (TS and Swift, golden case), retrieval, card jobs, source removal, and the iPad's VoiceOver, which now reads a printed page piece by piece (`PageReading.swift`). Older sections get theirs from the next pages run, without a preview |
| 4.8 Compositor | done | Composites native ink over the page as drawn |
| 4.9 Caches | done | Tiles purged on memory warning; PDF page images budgeted by `os_proc_available_memory` and purged; parsed artifacts bounded |
| 5.x Shell, routes, PadUI | done | |
| 6.1–6.7 Library, books, import, courses, Today, Recently deleted | done | |
| 7.1–7.11 Editor | done | Interactive printed pages from tap regions; "Work on it on its sheet" |
| 8.x AI | done | Bundles in Swift, reply viewer, job collectors |
| 9.x Cards | done | iPhone review/approve; iPad browse/edit and remote display; reminders |
| 10.x iPhone shell, capture, shortcuts, Review widget | done | |
| 11.x Settings | done | |
| 12.1 Migration acceptance re-run | done | `npm run check:upgrade` (`scripts/two-device/upgrade.mjs`): builds a hybrid build from git, its web screen writes the web app's own Dexie database, the current build is installed over it in place and killed at five points of its first launches; 21 checks pass from the last hybrid build and from the first (before any migration code). The migration now also moves page history and Local only PDFs' bytes, and skips when the web storage hasn't changed (no WebKit process at launch) |
| 12.2 Remove the web screens | done | No `WebScreen`, `StoreBridge` or `BlockRenderer`; WebKit linked only for the recovery reader (`otool -L`: extensions none); no renderer resources bundled; `check:native-harness` (75 checks) and `check:native-recovery` (46) pass on the build |
| 12.3 Web-side native hooks | done, **on branch `web-retire-hybrid`** | `native.ts`, `native-store.ts`, the share inbox's drain and `store-query.ts` gone; cards and the library read the web's own store; the Mac app's cover and navigate signals kept in `mac-app.ts`. Deploy once no hybrid build is installed: the iPhone 18 Pro Max still ran one on 2026-12-08 (a free-team install stops launching 7 days after it was made) |
| 12.4 Docs | done | Developer guide: iOS (artifacts, no web screens), Worker (native sign-in), sync, philosophy, web app; `ios/README.md` |
| 13.1 Accessibility | done (automated) | `AccessibilityUITests` audits every main screen on both devices: own views fixed (contrast tokens `Color.quiet`/`.warning`, Dynamic Type in `RichText` with pages pinned, wrapping titles, menu pickers at large sizes, one element per card, maths read in words). The VoiceOver walk-through with a person is in `docs/accessibility-review-checklist.md` |
| 13.2 Performance | iPhone done; iPad **re-run pending** | iPhone 16 Pro: 0 ms/s scrolling and zooming in every run (3 without printed content, 2 with), worst frame 8.4 ms, peak 422–552 MiB (baselines, third round). The misses were the main thread mounting pages (about 10 ms each there), not the render server: canvases are made ahead, a page's view is made and added in separate frames within the 4 ms budget, the focus event is written off the main thread. The profiler now opens notebooks as the device does (a reader on the iPhone) and drives scroll and zoom from a display link, as a finger does. iPad Pro: 0 ms/s on the old driver before these changes; the same run on this build and driver waits for the iPad to be unlocked |
| 13.3–13.5 Release matrix, physical checks, rollback | **owner** | Below |

## Storage on the devices

The removed web renderer left its block bitmaps in `Caches/blocks` (525 MB on the iPhone 16 Pro,
which had filled it: no new build would install). The app now deletes that folder at launch, and
profiling no longer leaves its scratch artifacts behind. The web view's own storage stays: it is the
migration's source and is never cleared (§7.12).

## Rollback (13.5)

The web screens are gone from this build, so the fallback switch is too; going back means
reinstalling an archived hybrid build (a forward fix is the normal path). What that build would see:

- **The store opens as it was.** The native builds kept the file, its name and migrations v1–v6;
  nothing was added to the schema. Rows written natively carry ordinary stamps the hybrid reads.
- **New files it ignores**: layout artifacts under Application Support/artifacts, the migration
  receipt and other new meta keys.
- **Sign-in**: the hybrid signs in with the web view's cookie, not the Keychain's native session. If
  that cookie is still there (a year's life) it syncs at once; otherwise it signs in again. The
  native session stays valid until revoked from the Mac or it expires (30 days).
- **Its web view's own copy** (Dexie) catches up from the Worker on its first sync. Rows it still
  holds from before the migration were already imported with their stamps and sent, so sending
  them again changes nothing.
- **Printed pages** draw with its bundled renderer again: bitmaps, the same layout as before, but not
  the artifacts, so ink on pages laid out natively on the iPad may sit differently there.

## Pending for the owner (needs hardware or a decision)

- **iPad re-run (13.2)**: unlock the iPad Pro, then `scripts/profile-ipad.mjs run --device <iPad>
  --workloads printed-none,printed-artifact` on this build.
- **Physical checks (13.4)**: Pencil and palm with the new overlays; camera and microphone with
  real permissions; the iPhone's card gestures and haptics; VoiceOver on a real card review;
  reminders' actions on the Lock Screen; GitHub sign-in through the system sheet; a 7-day re-sign.
- **12.3**: merge `web-retire-hybrid` once no hybrid build is installed anywhere: install the native
  build on the iPhone 18 Pro Max (its web storage moves in on first launch, as `check:upgrade`
  shows), or wait until 2026-12-15, a week after its last free-team install.
- **Merge and deploy**: Worker first (native sessions, `device.phone`, 30-day PDF retention,
  artifacts), then the web, then install the app on each device.
