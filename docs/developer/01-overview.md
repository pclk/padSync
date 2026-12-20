# Overview

Draw a line on the iPad. The Mac can show the tip moving before you lift the Pencil. Close
the notebook and open it tomorrow, and the line is still there. Two different paths make
this work. A live message carries the moving tip. A saved [[entity]] carries the finished
stroke. Only the second path can restore a page after a disconnect.

This guide follows those paths through the code. For the design priorities and the role of
each device, start with [Philosophy](#md-philosophy). For a first local run, see
[Testing and operations](#md-testing-and-operations). In the browser, hover, tap or focus a
dotted term for its definition. The web glossary collects them all. The Mac app
includes a searchable copy of the chapters under Help → Help and Developer Documentation.

## The five programs

| Program | Responsibility | Start reading here |
| --- | --- | --- |
| iPad and iPhone app | SwiftUI and UIKit screens, [[PencilKit|pencilkit]] writing, card review, captures, offline files and changes | `ios/PadSync/PadSyncApp.swift` and `ios/PadSync/Shell/AppShell.swift` |
| Mac app | Native library, reader, chat, dialogue, review, course management, settings and window lifecycle | `mac/PadSyncMac/App/AppDelegate.swift` and `mac/PadSyncMac/Shell/MacShellView.swift` |
| Web app | The browser UI, installable [[PWA|pwa]], optional Mac writing editor and services used by native Mac tools | `src/main.tsx` and `src/components/AppShell.tsx` |
| Cloudflare [[Worker|worker]] | Static site, sign-in, sync, chat, job queue, file access and live message routing | `worker/src/index.ts`, `worker/src/room.ts` and `worker/src/api/` |
| Mac [[bridge]] | Runs local commands, reads course files, calls signed-in AI tools and reports results | `bridge/padsync-bridge.ts`, `bridge/lib.ts` and `bridge/pipeline.ts` |

The **Mac app and the bridge are separate processes**. The bridge can keep taking jobs after
the window closes or the app quits. A working notebook connection tells you that sync can
reach the server. It tells you nothing about the Mac's power state, the bridge token or the
provider's login. Check those separately if a question stays queued.

## How they fit together

```text
iPad / iPhone         Mac native                 Browser / Mac editor
PadData + GRDB        PadData + GRDB             Dexie + IndexedDB
     |                     |                              |
     +---------- HTTPS /api/* and /ws --------------------+
                           |
               Worker → SyncRoom per account
                 |         |                 |
            assets      SQLite              R2
            out/        rows, jobs,         uploaded PDFs,
                        chats, prefs        layout files
                           |
                /bridge and /api/bridge/*
                           |
               Mac bridge → local files, AI tools, speech
```

For a signed-in user, the [[room]] is a Cloudflare [[Durable Object|durable-object]].
The room owns the account's [[SQLite|sqlite]] tables and connected sockets. The Worker
serves the site at `p.siew.dev` and also accepts connections at `sync.siew.dev`.
The browser and the native apps each keep their own database. Even on one Mac, reading a
row from the native store and reading it from the web editor are different operations.

### Trace a stroke

1. The iPad's canvas draws locally. While the Pencil moves, `LiveInk.swift` can send a
   temporary [[frame]] over the room's [[WebSocket|websocket]]. A following Mac can draw
   that preview immediately.
2. The iPad encodes the stroke and saves it in a local transaction. A [[dirty]] flag means
   this version still needs acknowledgement. The editor can do this offline.
3. `SyncEngine.swift` exchanges changes with the room. The room accepts newer versions,
   assigns sequence numbers and sends changes to connected peers. A peer that missed
   messages pulls the gap from its saved position.
4. The Mac commits the row through [[GRDB|grdb]]. A browser uses [[Dexie|dexie]] over
   [[IndexedDB|indexeddb]]. Each renders the saved ink in the page's coordinates. A lost
   preview cannot erase the saved line.

### Trace a question

1. A prompt on the iPad can target the chat open on the Mac. The sending device builds a
   [[bundle]] from the selected page, ink and context. An offline prompt waits in its outbox.
2. The room records the turn and its [[job]]. The bridge hears about queued work, claims it
   and runs the selected tool. The provider may receive the supplied context. Running the
   command on the Mac does **not** mean the model runs offline.
3. The bridge sends progress, answer text and any result files back through the Worker.
   A chat can show text as it arrives. Applying proposed edits is a separate operation.
   Once accepted, notebook and card edits travel by ordinary sync.

## The ideas everything rests on

- **Local writes come first.** Writing and reviewing downloaded material can continue
  offline. A notebook's row can arrive before its PDF. Check file availability separately
  before relying on a course offline. Guest data stays in a separate local store.
- **Conflicts are per row.** The higher [[hybrid logical clock|hlc]] stamp wins
  ([[last writer wins|lww]]). Two new strokes usually have different ids. Two edits to
  the same text box compete for one row. A [[soft delete|soft-delete]] travels like an edit.
- **Different records have different lifetimes.** The room stores notebook rows, chat turns
  and job state. A live view message is disposable. Original course files can stay on the
  Mac. Uploaded PDFs and shared page layouts live in [[R2|r2]].
- **Printed content and handwriting must line up.** Devices share a page width and can
  reuse a [[layout artifact|artifact]] for a given revision. Changing fonts or page layout
  can affect existing annotations. See [The iOS app](#md-the-ios-app).
- **Shared behaviour has two implementations.** Both native apps use the Swift packages in
  `ios/Packages/`. TypeScript implements the browser side. Tests compare their answers
  on shared examples. The Worker validates what can travel between them.

## Who uses which device

| Device | Main work | Where to look when a change spans devices |
| --- | --- | --- |
| iPad | Study, annotate, send a selection, inspect a reply | `ios/PadSync/Notebook/`, `ios/PadSync/Chat/` |
| Mac | Follow, manage files, talk to the AI, inspect results, run courses | `mac/PadSyncMac/Notebook/`, `mac/PadSyncMac/Chat/`, `mac/PadSyncMac/Sources/` |
| iPhone | Review and approve cards, send a capture, read on the go | `ios/PadSync/Cards/`, `ios/PadSync/Capture/` |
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
