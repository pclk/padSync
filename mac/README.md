# padSync for Mac

The Mac app: a hybrid native macOS shell (SwiftUI/AppKit Library, Books, Flashcards & keyboard
Approval Queue, and PDFKit/Artifact Notebook canvas over GRDB `PadData`, plus a lazy scoped
`WKWebView` for AI Chat, Courses/Pipeline and Settings; toggle with `⌘⌥W`) with native PDFKit and
Quartz offloads (`padsyncMacNative`), notifications, a Dock badge, the bridge in the menu bar, and
`padsync://` links and Handoff from the iPad. How it works and why: `docs/developer/06-mac-app.md`,
`docs/mac-app-plan.md`, and `docs/mac-native-plan.md`.

The browser tab stays supported: everything the web app does works in Safari or Chrome too. The app
only adds to it.

## Build and run

```bash
brew install xcodegen
npm ci   # from the repository root, for the local Sources Markdown reader
cd mac
cp Config/Local.xcconfig.example Config/Local.xcconfig   # optional: your team, for Handoff
xcodegen                                                  # regenerate the project after pulling
open PadSyncMac.xcodeproj                                 # press ⌘R
```

Or from the command line, then copy it to Applications:

```bash
xcodebuild -project PadSyncMac.xcodeproj -scheme PadSyncMac -configuration Release \
  -derivedDataPath build -destination 'platform=macOS' build
cp -R build/Build/Products/Release/padSync.app /Applications/
```

Without `Local.xcconfig` the app is signed to run on this Mac only, which is all it needs, and it
doesn't expire. Handoff from the iPad needs both apps signed by the same team: set
`DEVELOPMENT_TEAM` to the one in `ios/Config/Local.xcconfig`. The first notification asks for
permission, and the first dialogue turn asks for the microphone.

`PADSYNC_HOST` in `Config/Base.xcconfig` is the deployment it shows (`p.siew.dev`).

## Local dialogue on Apple silicon

Install `uv` and run `scripts/prepare-mac-speech.sh` from the repository root once, or after clearing
the model cache. This downloads the speech dependencies and warms both models with synthetic audio.
The native app runs them offline. Set `TEST_RUNNER_PADSYNC_TEST_SPEECH=1` when running the tests to
exercise Kokoro synthesis, Parakeet transcription and the outgoing chat request.

## Tests

```bash
xcodebuild -project PadSyncMac.xcodeproj -scheme PadSyncMac -destination 'platform=macOS' test
```

The unit tests cover links and Handoff, the bridge's status and location, notices from the page and
download names. Local verification runs them on changes under `mac/`.

The end-to-end check runs the Debug app against a local Worker beside a touch "iPad" browser
(`scripts/two-device/mac-app.mjs`, `npm run check:mac-app`): native sync and PDF export share a single launch with web checks. The parked window
receives the iPad's stroke and a streaming reply, the reply and a new card ask for notifications, the
Dock badge counts cards waiting, and padsync:// links open. Its window appears on the Mac while it
runs. Use `-- --soak` for a ten-minute park or `-- --audio` for audible probes.

## Debugging

Safari → Develop → padSync shows the page's Web Inspector. A Debug build launched with
`-testControlPort <port>` answers the control server (`PadSyncMac/Debug/TestControlServer.swift`);
`PADSYNC_TEST_BASE_URL` and `PADSYNC_TEST_SESSION` point it at a local Worker, signed in, with a
store of its own.
