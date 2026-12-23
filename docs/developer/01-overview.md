# Overview

A stroke takes two paths. When enabled, live messages preview the moving Pencil tip on the Mac.
The iPad saves the finished stroke as an [[entity]]. Only the saved row can
restore the stroke after a disconnect.

See [Philosophy](#md-philosophy) for device roles and [Testing and operations](#md-testing-and-operations)
for local setup. The web guide defines dotted terms on hover, tap or focus.
On Mac, open **Help → Help and Developer Documentation** to search offline.

## The five programs

| Program | Responsibility | Start reading here |
| --- | --- | --- |
| iPad and iPhone app | SwiftUI and UIKit screens, [[PencilKit|pencilkit]] writing, card review, captures, remote jobs, offline files and changes | `ios/PadSync/PadSyncApp.swift` and `ios/PadSync/Shell/AppShell.swift` |
| Mac app | Native library, notebook reader and image/text editor, chat, dialogue, review, course management, settings and window lifecycle | `mac/PadSyncMac/App/AppDelegate.swift` and `mac/PadSyncMac/Shell/MacShellView.swift` |
| Web app | The browser UI, installable [[PWA|pwa]], optional Mac writing editor and services used by native Mac tools | `src/main.tsx` and `src/components/AppShell.tsx` |
| Cloudflare [[Worker|worker]] | Static site, sign-in, sync, chat, job queue, file access and live message routing | `worker/src/index.ts`, `worker/src/room.ts` and `worker/src/api/` |
| Mac [[bridge]] | Runs local commands, reads course files, calls signed-in AI tools and reports results | `bridge/padsync-bridge.ts`, `bridge/lib.ts` and `bridge/pipeline.ts` |

Quitting the **Mac app** can leave the **bridge** running. If edits sync but
questions stay queued, check that the Mac is awake, its bridge token is valid
and the provider is signed in.

## How they fit together

![The native apps use SQLite and the browser uses IndexedDB. Each connects to the Worker, which routes account data to SyncRoom and files to R2. A separate Mac bridge runs AI tools.](figures/architecture.svg)

Each signed-in account has a [[room]], a Cloudflare [[Durable Object|durable-object]]
with its own [[SQLite|sqlite]] tables and sockets. The Worker serves `p.siew.dev`
and accepts connections at `sync.siew.dev`. Each client has a separate database,
even the native reader and web editor on the same Mac.

### Trace a stroke

1. `LiveInk.swift` can preview the stroke on a following Mac over the direct
   iPad connection or through a temporary [[frame]] on the room's [[WebSocket|websocket]].
2. The iPad encodes the stroke in a local transaction, even offline. The row stays
   [[dirty]] until acknowledged.
3. `SyncEngine.swift` exchanges changes with the room, which assigns sequence
   numbers to newer versions and pushes them to peers. Peers pull missing
   rows from their saved positions.
4. The Mac commits via [[GRDB|grdb]], the browser via [[Dexie|dexie]] over
   [[IndexedDB|indexeddb]]. Both render saved ink in page coordinates.

### Trace a question

![The iPad queues a prompt locally. The room records the job, the Mac bridge claims it and results return through the room.](figures/question-route.svg)

The iPad can target the Mac's open chat. It builds a [[bundle]] from the
selected page, ink and context, queuing it locally if offline. The room records
the turn as a [[job]]. The bridge claims it and runs the selected tool on the
Mac. The tool may send context to an online provider.

The Worker relays progress, streaming text and result files. Proposed notebook
and card edits enter ordinary sync only after acceptance.

## What clients share

- **Rows.** The higher [[hybrid logical clock|hlc]] stamp wins per row
  ([[last writer wins|lww]]). Two strokes have separate ids. Edits to one text box
  compete. A [[soft delete|soft-delete]] follows the same rule.
- **Files.** A synced row can arrive before its PDF. Check downloads before
  going offline. Uploaded PDFs and shared layouts live in [[R2|r2]]. Course
  PDFs under 50 MB each upload from the native Mac app. Larger originals
  and other file types need the Mac bridge. Guest data stays local.
- **Coordinates.** Clients share a page width and can reuse a [[layout artifact|artifact]]
  per revision. Reflow can move text away from existing ink. See [The iOS app](#md-the-ios-app).
- **Behaviour.** Both native apps use Swift packages in `ios/Packages/`. Shared
  examples test Swift and browser TypeScript against the same inputs. The Worker
  validates exchanged data.

## Who uses which device

| Device | Main work | Where to look when a change spans devices |
| --- | --- | --- |
| iPad | Study, annotate, send a selection, inspect a reply | `ios/PadSync/Notebook/`, `ios/PadSync/Chat/` |
| Mac | Follow, edit images and text, manage files, talk to the AI, inspect results, run courses | `mac/PadSyncMac/Notebook/`, `mac/PadSyncMac/Chat/`, `mac/PadSyncMac/Sources/` |
| iPhone | Review and approve cards, capture, read, start course work and control jobs | `ios/PadSync/Cards/`, `ios/PadSync/Capture/`, `ios/PadSync/Jobs/` |
| Browser | Study, edit and manage from a tab, including on a Mac without the app | `src/components/`, `src/lib/`, `src/ink/` |

## Repository map

| If you want to change… | Follow the code through… |
| --- | --- |
| A synced field | `src/lib/types.ts` → the writer and reader in `src/lib/` → `ios/Packages/PadModel/` and `ios/Packages/PadData/` → the wire checks in `worker/src/core.ts` |
| A screen | The route in the relevant shell → its view and model → the store or HTTP client. A change to a React screen alone reaches only callers of that screen. |
| Course output | `src/lib/course-processing.ts` → `bridge/pipeline.ts` → `src/lib/pipeline.ts` and `src/lib/course-jobs.ts` |
| The printed layout | `ios/renderer/` → generated `ios/PadSync/Renderer/` → `mac/PadSyncMac/Web/ArtifactMaker.swift` and the page readers |
| A regression | `tests/` for [[Vitest|vitest]], Swift package and app tests for native behaviour, `scripts/two-device/` for real exchanges |
| This guide | `docs/developer/`, `src/components/doc/guide.ts` and `mac/PadSyncMac/Shell/MacTools.swift` |

## Reading order

- **Storage and transport** → [Data model](#md-data-model), [Sync](#md-sync), [The Worker](#md-the-worker).
- **Screens and writing** → [The web app](#md-the-web-app), [Ink and the notebook editor](#md-ink-and-the-notebook-editor), [The iOS app](#md-the-ios-app), [The Mac app](#md-the-mac-app).
- **AI and study** → [The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs), [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice), [Courses and the pipeline](#md-courses-and-the-pipeline), [Studying](#md-studying).
- **Contributing** → [Testing and operations](#md-testing-and-operations), [History and decisions](#md-history-and-decisions).
