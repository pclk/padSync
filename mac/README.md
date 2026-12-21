# padSync for Mac

The main window uses SwiftUI and AppKit. Library, Books, Cards, Chats,
Sources, Settings and notebook editing use the native store. **Write on
this Mac** opens the web editor for drawing. Some course and document tools also use
WebKit. The [Mac app chapter](../docs/developer/06-mac-app.md) explains the
boundary. A browser tab runs the [web client](../docs/developer/04-web-app.md)
and syncs through the same Worker.

The [AI bridge](../docs/developer/08-bridge.md) runs separately. Its menu
bar item reports which tools can take jobs. The offline guide is under
**Help → Help and Developer Documentation**.

## Editing a notebook

Click a page and press **⌘V** to paste an image or plain text at that point.
You can also drop an image file or text onto the page. Right-click the
page or use **+** to insert a picture or create a text box.

- Drag an item to move it. Use the arrow keys to nudge it and Shift for larger steps.
- Drag a picture corner to scale it proportionally. Double-click to crop,
  adjust the edges or move the crop area, then press Return to apply or Esc to cancel.
- Double-click a text box to change its text or font size. Drag either side to reflow the text.
- Use **⌘C**, **⌘X**, Delete, **⌘Z** and **⇧⌘Z** on the focused page.
  Click blank paper or press Esc to deselect and allow iPad following to resume.

## Build and run

Use Xcode with the macOS 15 deployment target and install XcodeGen. Run
commands from the repository root. XcodeGen builds the local Markdown
reader using the root npm dependencies.

```bash
brew install xcodegen
npm ci
(cd mac && xcodegen)
open mac/PadSyncMac.xcodeproj
```

Choose the PadSyncMac scheme and press ⌘R. Regenerate the project after
pulling changes to its sources or `mac/project.yml`. The default signature
runs on this Mac. For Handoff, copy `mac/Config/Local.xcconfig.example` to
`mac/Config/Local.xcconfig` and set `DEVELOPMENT_TEAM` to the team used by
the iPad. Check `PADSYNC_HOST` in `mac/Config/Base.xcconfig` before connecting
a development build to another deployment.

For a local Release install run

```bash
node .claude/skills/ship/scripts/ship.mjs --targets mac --config Release
```

The installer coordinates replacement across worktrees. Rebuild for changes
to the shared Swift packages, the bundled renderer, speech helper or
`docs/developer/` as well as Mac sources. Deploying the site updates the
browser guide. The installed app reads its own resource folder.

## Local dialogue on Apple silicon

Install `uv` and run `scripts/prepare-mac-speech.sh` from the repository root once, or after clearing
the model cache. This downloads the speech dependencies and warms both models with synthetic audio.
The native app runs them offline. Set `TEST_RUNNER_PADSYNC_TEST_SPEECH=1` when running the tests to
exercise Kokoro synthesis, Parakeet transcription and the outgoing chat request.

## Tests and debugging

Install Worker dependencies with `npm ci --prefix worker` and follow the
[local secrets and Chromium setup](../scripts/two-device/README.md).
Run the unit tests and then the end-to-end check from the root.

```bash
node .claude/skills/verify/scripts/verify.mjs --run --only mac-unit
node .claude/skills/verify/scripts/verify.mjs --run --only mac-app
```

The second command builds the site and starts a private Worker. One silent
Debug window checks native navigation, sync and the badge, switches to web
mode and exercises PDF export, parking, notifications and links beside a
touch browser. Keep the default random control port. If it fails, check
the log, exit code and signal before retrying. Never quit by app name or
bundle id while other checkouts may be testing.

Use Xcode for native views and Safari’s Develop menu for a loaded web view.
The Debug control server in `PadSyncMac/Debug/TestControlServer.swift` starts
with `-testControlPort`. The harness provides `PADSYNC_TEST_BASE_URL` and
`PADSYNC_TEST_SESSION` and isolates its test store.
