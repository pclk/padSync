# Overview

padSync is a study notebook that lives on two devices at once. You write with the Apple Pencil on an
**iPad**, and every stroke appears a moment later on a **Mac**. On the Mac a side panel follows
whatever page the iPad is on, and from there you can hand that page to an AI model (Claude Code,
Codex or Antigravity), which runs on the Mac itself under your own subscription. Around that core
the app has grown a course library, generated weekly study pages, flashcards with spaced
repetition, spoken conversations with the AI, and practice tools built from your own mistakes.

This guide explains how all of that works inside. It is written for someone who wants to understand
the app well enough to change it: which program does what, where the data lives, how it moves
between devices, and why things were built the way they were. It was assembled from every design
note, handoff and README in the repository and checked against the code as it is today. When an
older note and the code disagreed, the code won.

Terms with a dotted underline, such as [[entity]] or [[hlc]], have a short explanation: hover over
them, focus them with the keyboard, or tap them on a touch screen. The [Glossary](#md-glossary) at
the end lists them all.

## The five programs

padSync is not one program but five, written in three languages, that agree on one shared data
format. Knowing which of the five you are looking at is the first step to understanding any piece
of code.

### 1. The web app (`src/`)

Every screen you see in a browser is the web app: the library of notebooks, the notebook editor,
the Mac's side panel and chat, the flashcards, the course pages and the settings. It is a
React [[single-page-app]] built with [[vite]], as a [[static-export]], meaning
`npm run build` produces a folder of plain HTML, JavaScript and CSS files with no server code at
all. Every piece of user data is read in the browser, from the device's own database
([[indexeddb]], accessed through the [[dexie]] library).

The same web app runs in five places: in the Mac app, in a Mac browser, as a [[pwa]] on the iPad
(the original way padSync ran on the iPad, still supported), on an iPhone, and inside the native iOS
app, where it provides every screen except the notebook editor.

### 2. The iOS app (`ios/`)

A native app for the 13" iPad Pro, written in Swift. It exists because handwriting needs to feel
instant and because Apple Pencil Pro features (squeeze, barrel roll, hover) are only available to
native code. The app is a **hybrid**: the notebook editor is native, drawing with Apple's
[[pencilkit]] and storing data in its own [[sqlite]] database (through [[grdb]]), while the library,
chat, cards and settings are the web app shown inside a [[wkwebview]]. The same build installs on an
iPhone, where it becomes a read-only reader and a flashcard reviewer.

### 3. The Worker (`worker/`)

The server. It is a Cloudflare [[worker]], a small program that runs on Cloudflare's network close
to wherever the request comes from. It does three jobs: it serves the web app's static files, it
answers the HTTP API (`/api/...`), and it hosts each user's [[durable-object]], a single long-lived
object that owns that user's entire database. PDFs are stored separately in Cloudflare's [[r2]]
file storage. Everything is deployed at `p.siew.dev`.

### 4. The Mac bridge (`bridge/`)

A Node.js program that runs in the background on your Mac (installed as a [[launchd]] agent, so it
starts at login). The Worker never calls an AI model itself. Instead, when you ask a question, the
Worker records a [[job]], and the [[bridge]] on your Mac picks it up, runs the AI command-line tool
you are signed in to, and streams the answer back. The bridge also does the heavy course work:
scanning course folders, reading PDFs and lecture recordings, writing study pages, speech
recognition and speech synthesis for spoken conversations, and serving lecture videos.

### 5. The Mac app (`mac/`)

A small native macOS app, in Swift, that shows the web app in a [[wkwebview]] and adds only what a
browser tab can't do: its window keeps working while it's out of sight, so the Mac hears the iPad's
ink and the AI's replies at once; notifications and a Dock badge; the bridge in the menu bar; and
padsync:// links and [[handoff]] from the iPad. It's the main way to use padSync on the Mac, and the
browser tab stays supported. See [The Mac app](#md-the-mac-app).

## How they fit together

```
 iPad app (native editor + web screens)        Mac app or browser (web app, side panel, chat)
   GRDB SQLite ─┐                                    ┌─ IndexedDB (Dexie)
                │  WebSocket /ws: push dirty rows,   │
                └────── pull since cursor, ──────────┘
                        rows of other devices pushed straight down
                                    │
             Cloudflare Worker ── static files (out/), HTTP API /api/*
                 └── Durable Object "SyncRoom", one per user: its own SQLite
                       entities · events · jobs · chats · prefs · tokens
                 └── R2: notebook PDFs
                                    │  /bridge socket ("a job was queued"), /api/bridge/*
                                    ▼
                    Mac bridge (bridge/padsync-bridge.ts)
                      ├── claude / codex / agy CLIs, each in a throwaway job folder
                      ├── course folders ~/padSync/Courses/<CODE>/ → the pipeline
                      ├── Lectern lecture library, served over a Cloudflare tunnel
                      └── speech: Whisper and Parakeet (in), Kokoro (out)
```

Follow one stroke through this picture. You draw it on the iPad. The iOS app saves it to its own
SQLite database at once, marked as not yet sent. A moment later the app's sync engine sends it up
its [[websocket]] to your [[room]] in the Worker. The room stores it and immediately sends it down
every other open socket, so the Mac's browser receives it, saves it in IndexedDB and draws it. If
you then ask the AI about that page, the Mac's browser packages the page into a [[bundle]] and
creates a job; the room tells the bridge over the bridge's own socket; the bridge runs Claude Code
on the bundle in a temporary folder and streams the answer back through the Worker to the chat.

## The ideas everything rests on

These six technical ideas follow from the priorities in [Philosophy](#md-philosophy) (speed and not
disrupting the user above all), and explain most of the design decisions you will meet in the code.

1. **Everything is an entity.** Notebooks, pages, strokes, text boxes, pictures, device positions,
   folders, flashcards, card schedules, course files and study records are all stored the same
   way: as a small JSON document with an id, a kind, a parent and a timestamp. One table holds them
   all, on every device and on the server. Adding a new kind of thing to padSync means adding a new
   kind of entity, not a new table. See [Data model](#md-data-model).
2. **Offline first.** Every change is written to the device's own database before anything else
   happens, and the screen updates from that database. The network is only used afterwards, in the
   background, to exchange changes with the server. Nothing you do waits for the network, and the
   iPad works fully on a plane.
3. **The newest change wins, per entity.** Each entity carries a [[hlc]] timestamp. When two
   devices change the same entity, the one with the newer timestamp wins everywhere
   ([[lww]]). This is simple and predictable, and works well because entities are small: two
   devices drawing on the same page create different strokes, so they never conflict.
4. **Nothing is really deleted.** Deleting something writes it again with a "deleted" flag
   ([[soft-delete]]). That is what makes undo, page history and *Recently deleted* possible, and it
   is how a delete reaches devices that were offline when it happened.
5. **One room per user.** The server keeps each user's data in a single [[durable-object]]. Because
   one object handles one request at a time, there are no race conditions between devices on the
   server, and because it holds every device's socket, it can pass live messages between them (ink
   still being drawn, the iPad's scroll position, spoken subtitles) without storing them.
6. **The Mac does the thinking.** No AI provider is ever called from the server. Jobs wait in the
   room until a bridge claims them. That keeps API keys off the server, uses your existing
   subscriptions instead of paid API credits, and lets the AI read files that only exist on your
   Mac (course folders, lecture recordings).

There is one more rule that follows from the first: **three runtimes, one schema**. The web app, the
Worker and the iOS app each have their own copy of the entity format. A new entity kind or a new
field that has to travel between devices must be added to all three together: the web app
(`src/lib/types.ts`, `src/lib/db.ts`, `src/lib/sync.ts`), the Worker (`worker/src/core.ts`) and iOS
(`ios/Packages/PadData`: `Records.swift`, `AppDatabase.swift`, `SyncEngine.swift`). The Worker
rejects a whole upload if it contains a kind it doesn't recognise, so the Worker has to be deployed
first.

## Who uses which device

The roles are deliberate, and they shape many decisions:

- **iPad: where you study.** Writing happens here, in the native app. It is the device that
  publishes "where I am" for others to follow.
- **Mac: where you manage and talk to the AI.** Its side panel follows the iPad, shows the chat,
  and its bridge runs every AI job. The Mac app keeps all of that working while its window is put
  away. The Mac can write too (with a mouse or trackpad) in the web
  editor, but it is not the main writing device.
- **iPhone: reading and reviewing.** A read-only reader for notebooks, the flashcard reviewer, a
  remote control for reviewing cards on the Mac's big screen, and a camera for capturing whiteboard
  photos onto the page you are on.

## Repository map

| Path | What's there |
| --- | --- |
| `src/main.tsx` | The web app's entry: its routes, one per screen, each loaded on first use, inside `src/components/AppShell.tsx`. `/doc` is this guide (`src/components/doc/`). |
| `src/components/` | React components: `Library.tsx`, `NotebookEditor.tsx`, `SectionView.tsx`, `SidePanel.tsx`, and folders for `chat/`, `cards/`, `sources/` (courses) and `lecture/`. |
| `src/lib/` | Everything that isn't drawing UI: the local database, sync, timestamps, AI bundles, the chat API, cards, the course pipeline's client side, study logic. About 150 small modules; each starts with a comment saying what it's for, which is the fastest way to find your way around. |
| `src/ink/` | The web's handwriting engine: pointer input, stroke clean-up, rendering into tiles, pen settings, and recording and replaying Pencil input for tests. |
| `worker/src/` | The server: `index.ts` (entry point and the socket message format), `room.ts` (routing and sockets), `core.ts` (the sync store), `schema.ts` (database migrations), and `api/` with one module per area of the API. |
| `bridge/` | The Mac bridge: `padsync-bridge.ts` (the command-line tool and job loop), `lib.ts` (running agents), `harness*.ts` (sub-agents), `pipeline.ts` and its helpers (courses), `speech*.ts` (voice), `lectern*.ts` (lectures). |
| `mac/` | The Mac app: `PadSyncMac/` with `App`, `Web`, `Window`, `Bridge` and `Debug`, plus unit tests. |
| `ios/` | The native app: `PadSync/` with `Notebook`, `Store`, `Sync`, `Web`, `Controls`, `Chat` and `Cards`, the `PadModel` and `PadData` packages in `Packages/`, plus the share extension, the widget, unit tests and the bundled web renderer. |
| `scripts/` | Build helpers, the two-device and native test harnesses, the pipeline evaluator, the staging check, Pencil latency and profiling tools. |
| `tests/` | About 190 [[vitest]] test files: the app's logic, the bridge end to end with fake AI tools, and the Worker's API running in-process. |
| `docs/` | This guide's source (`docs/developer/`), the implementation sequence (the plan of record for fixes and features), and a manual accessibility checklist. |

## Reading order

Each chapter stands on its own, but they build on each other. [Philosophy](#md-philosophy) comes
first because it explains the priorities behind every design decision in the rest.

- **The core**: [Data model](#md-data-model) → [Sync](#md-sync) → [The web app](#md-the-web-app) →
  [Ink and the notebook editor](#md-ink-and-the-notebook-editor) → [The iOS app](#md-the-ios-app).
- **The server and the AI**: [The Worker](#md-the-worker) →
  [The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs) →
  [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice).
- **Studying**: [Courses and the pipeline](#md-courses-and-the-pipeline) →
  [Studying](#md-studying).
- **Working on the code**: [Testing and operations](#md-testing-and-operations) and
  [History and decisions](#md-history-and-decisions), which explains how padSync got to its current
  shape and why some things that look odd are the way they are.
