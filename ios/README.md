# padSync for iPad (native)

A native shell around padSync for the 13" iPad Pro with Apple Pencil Pro. The notebook editor is
native (PencilKit canvases, one per section, with the app's own SQLite store and sync); library,
AI import, chat and settings are the deployed web app in a WKWebView. Design and phases: [../docs/ios-native-2026-11-21.md](../docs/ios-native-2026-11-21.md).

## One-time setup (free Apple ID)

1. Install Xcode, open it once, add your Apple ID in **Settings → Accounts**. A "Personal Team"
   appears; that's the free signing team.
2. `brew install xcodegen`
3. `cp Config/Local.xcconfig.example Config/Local.xcconfig` and set `DEVELOPMENT_TEAM` to your
   team id (Xcode → Settings → Accounts → your Apple ID shows it, or pick the team once in the
   target's *Signing & Capabilities* tab and copy it from there).
4. On the iPad: **Settings → Privacy & Security → Developer Mode** on (restarts). Connect it to
   the Mac with USB-C and tap *Trust*.

## Build and install

```bash
cd ios
xcodegen                    # regenerate PadSync.xcodeproj after pulling or editing project.yml
open PadSync.xcodeproj      # pick the iPad as the run destination, press ⌘R
```

First launch on the iPad says *Untrusted Developer*: **Settings → General → VPN & Device
Management →** your Apple ID → **Trust**.

From the command line instead (iPad connected or on the same Wi-Fi after the first USB run):

```bash
xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS,name=<iPad name>' \
  -derivedDataPath build -allowProvisioningUpdates build
xcrun devicectl device install app --device '<iPad name>' build/Build/Products/Debug-iphoneos/padSync.app
```

**Free accounts expire the install after 7 days.** The app then won't open; build and run again
(data stays). At most 3 side-loaded apps per device.

## iPhone

The same app installs on an iPhone (pick it as the run destination). There it is for reading and
reviewing, not writing:

- The library and the cards (`/cards`) are the web screens, as on the iPad.
- A notebook opens in a **read-only reader**: the iPad editor's column with every tool, gesture and
  the Pencil turned off (`EditorContext.readOnly`), fitted to the width; pinch to zoom, or turn the
  phone for wide pages. It doesn't publish where it is, so the chat's "where the iPad is" stays the
  iPad's. **Cards** opens that notebook's cards.
- It doesn't reopen the last notebook at launch.
- **Cards to review** reminders: local notifications at 9:00 on days with cards waiting, and the
  icon's badge (`PadSync/Cards/CardReminders.swift`, docs/cards.md).

The free account's limits count per device: 7-day re-signing, and at most 3 side-loaded apps.

## Layout

| Path | What |
| --- | --- |
| `project.yml` | XcodeGen spec (the `.xcodeproj` is generated, not committed) |
| `Config/Base.xcconfig` | `PADSYNC_HOST` (deployment), `PADSYNC_BUNDLE_ID` |
| `PadSync/Web/WebScreen.swift` | WKWebView; sends `/notebook?id=…` to the native editor |
| `PadSync/Notebook/` | the native notebook editor: `NotebookScreen.swift` (SwiftUI entry), `NotebookViewController.swift` (the scrolling column, mounting sections near the screen, zoom with `ZoomFit.swift`), `SectionView.swift` (one section: page content, its PencilKit canvas, saving its ink), `Sections.swift` (section writes), `Tools.swift`, `TextBoxes.swift`, `StrokeCodec.swift` (PencilKit stroke ⇄ the shared stroke JSON), `InkMerge.swift` (applying synced ink to a canvas), `LiveInk.swift` (strokes streamed to the Mac while drawn), `BlockRenderer.swift` (page content from the bundled renderer), `PDFStore.swift` (PDF pages offline), `Handwriting.swift` (Vision handwriting search), `ReadingPosition.swift`, `Contents.swift` / `ContentsSheet.swift`, `ReaderBar.swift`, `AskSelection.swift` |
| `PadSync/Store/` | GRDB SQLite store mirroring the web's entities and events: `AppDatabase.swift`, `Records.swift`, `Queries.swift`, `HLC.swift`, `JSONValue.swift` |
| `PadSync/Sync/` | `SyncEngine.swift` (push dirty rows, pull since a cursor, a port of `src/lib/sync.ts`), `SyncSocket.swift` (the room WebSocket) |
| `PadSync/Web/StoreBridge.swift` | lets the web half read and write the native store (cards, notebooks made in the web library) |
| `PadSync/Controls/` | lasso, tool circles and fan, gestures, Pencil hover, box resizing, prompts, device settings |
| `PadSync/Cards/CardReminders.swift` | card review reminders and badge |
| `PadSyncShare/`, `PadSyncWidget/`, `Shared/` | the share extension (PDF inbox), the widget, and what they share with the app (app group) |
| `PadSyncTests/` | unit tests (`xcodebuild test`, see the repository's implementation-sequence README) |
| `PadSync/Chat/` | Ask AI: lasso, the selection bundle, chat API client, answer sheet |
| `PadSync/Renderer/` | bundled block renderer, built from `renderer/` by `node scripts/build-ios-renderer.mjs` (commit the output) |
| `PadSync/Server.swift` | server URL, web sign-in cookie for native requests |
| `scripts/make-icon.swift` | renders the app icon (same as `src/app/icon.tsx`) |

A stroke, end to end: PencilKit draws it on the section's canvas (`LiveInk.swift` streams its
points to a following Mac meanwhile) → `SectionView.canvasViewDrawingDidChange` → `saveInk()` encodes it
(`StrokeCodec.data`) → `AppDatabase.save` stamps it with the clock and marks it dirty in SQLite →
`SyncEngine.requestEditSync()` pushes it over `SyncSocket`. Ink arriving from elsewhere goes the
other way: `SyncEngine` stores it, and `InkMerge.plan` applies it to the open canvas.

The web app detects the native shell through `window.webkit.messageHandlers.padsync`
(`src/lib/native.ts`) and posts `{ type: "openNotebook", id }` instead of routing. Debug the
web half from the Mac: Safari → Develop → (iPad) → padSync.
