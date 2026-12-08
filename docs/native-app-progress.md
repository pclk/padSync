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
| 4.7 Pipeline semantic tree | **not done** | Long-term pipeline work (D2): HTML, AI text and native semantics from one traversal. Not needed for the app today, since artifacts carry text runs and actions. A course-generation change, best planned with that pipeline |
| 4.8 Compositor | done | Composites native ink over the page as drawn |
| 4.9 Caches | done | Tiles purged on memory warning; PDF page images budgeted by `os_proc_available_memory` and purged; parsed artifacts bounded |
| 5.x Shell, routes, PadUI | done | |
| 6.1–6.7 Library, books, import, courses, Today, Recently deleted | done | |
| 7.1–7.11 Editor | done | Interactive printed pages from tap regions; "Work on it on its sheet" |
| 8.x AI | done | Bundles in Swift, reply viewer, job collectors |
| 9.x Cards | done | iPhone review/approve; iPad browse/edit and remote display; reminders |
| 10.x iPhone shell, capture, shortcuts, Review widget | done | |
| 11.x Settings | done | |
| 12.1 Migration acceptance re-run | **partly** | `LegacyMigrationTests` read real WebKit IndexedDB (newer rows with their stamps, nothing twice, queued asks with the same ids); the owner's devices have migrated. Not built: an in-place-upgrade harness that installs a hybrid build, seeds its storage and kills at every boundary (§7.12 step 10) |
| 12.2 Remove the web screens | done | No `WebScreen`, `StoreBridge` or `BlockRenderer`; WebKit linked only for the recovery reader (`otool -L`: extensions none); no renderer resources bundled; `check:native-harness` (75 checks) and `check:native-recovery` (46) pass on the build |
| 12.3 Web-side native hooks | **waits** | Only after every supported hybrid build has retired, since they still load the hosted pages. Kept off this branch so deploying it can't break one |
| 12.4 Docs | done | Developer guide: iOS (artifacts, no web screens), Worker (native sign-in), sync, philosophy, web app; `ios/README.md` |
| 13.1 Accessibility | done (automated) | `AccessibilityUITests` audits every main screen on both devices: own views fixed (contrast tokens `Color.quiet`/`.warning`, Dynamic Type in `RichText` with pages pinned, wrapping titles, menu pickers at large sizes, one element per card, maths read in words). The VoiceOver walk-through with a person is in `docs/accessibility-review-checklist.md` |
| 13.2 Performance | iPad done; **iPhone open** | iPad Pro: scroll and zoom meet the 1 ms/s budget (baselines). iPhone 16 Pro: now at 120 Hz (it ran at 60), single missed frames remain, 5–41 ms/s; Instruments couldn't attach to tell render from commit hitches |
| 13.3–13.5 Release matrix, physical checks, rollback | **owner** | Below |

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

- **iPhone hitches (13.2)**: with Instruments attached to the iPhone 16 Pro (it showed the devices
  offline from mid-session on), record `scripts/profile-ipad.mjs run --device <iPhone> --trace` and
  the Animation Hitches template to tell render-server hitches from commit hitches.
- **Physical checks (13.4)**: Pencil and palm with the new overlays; camera and microphone with
  real permissions; the iPhone's card gestures and haptics; VoiceOver on a real card review;
  reminders' actions on the Lock Screen; GitHub sign-in through the system sheet; a 7-day re-sign.
- **12.1**: decide whether to build the in-place-upgrade harness, or to declare that no hybrid build
  needs a direct upgrade any more (every device the owner uses already runs a native build).
- **12.3**: once no hybrid build is installed anywhere, remove `src/lib/native.ts`,
  `native-store.ts` and their callers on the web.
- **4.7**: plan the pipeline's semantic tree with the course-generation work.
- **Merge and deploy**: Worker first (native sessions, `device.phone`, 30-day PDF retention,
  artifacts), then the web, then install the app on each device.
