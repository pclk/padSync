# The Mac app: implementation plan

Status: **built, revision 4** (2026-12-07): phases 0–7 done and checked (§5, §8). What's left needs a person or the signing team, not code (§8, "Left for the owner"). Owner: Wei Heng.

The how-it-works lives in the developer guide's chapter *The Mac app* (`docs/developer/06-mac-app.md`); this document keeps the reasons, the measurements and the record of what was checked.

## 1. Goal

A small native macOS app, written in Swift, that shows the existing web app in a `WKWebView` and adds
only what a browser tab can't do. The web app stays the one implementation of every Mac screen (the
library, chat, sources, settings, cards); the app is the window it lives in.

It exists because of the Mac's role in the philosophy (`docs/developer/00-philosophy.md`, "The role
of each device"): the Mac is the **hub**, always on, following the iPad and running the AI's work in
the background. A browser tab is a poor hub: browsers suspend what they can't see.

Not goals: a native rewrite of any screen, a Mac editor with native ink, App Store distribution, or
replacing the bridge's Node code.

## 2. What it fixes

| Problem today | Where | What the app does |
| --- | --- | --- |
| A hidden tab closes the sync socket, so the Mac stops hearing about the iPad's ink and position until it's shown again. | `src/lib/sync-socket.ts` (`suspend` on hidden), `src/lib/native.ts` (`pageShown`) | Tells the page it is a hub that stays awake (§4.1), so the socket stays open and following is ready the moment you look. |
| The chat stops checking for replies while the tab is hidden. | `09-chat-and-voice.md`, "Streaming without wasting requests" | The same: replies keep streaming, and a notification says when one finishes. |
| Course jobs poll five times slower while hidden. | `src/lib/course-jobs.ts` | The same, plus a notification when a pipeline run finishes. |
| Nothing tells you an answer or a run is ready unless the tab is in front. | | Notifications (`UNUserNotificationCenter`) and a Dock badge. |
| Dialogue mode depends on the browser's autoplay and microphone rules. | `src/lib/dialogue.ts` | Audio may play without a gesture, and the microphone is granted to padSync's own address once. |
| The bridge is set up by pasting a token into a terminal and runs as a separate launchd agent you can't see. | `08-bridge.md`, "Installing and running the bridge" | A menu-bar status for the bridge (running, waiting for jobs, which logins), and set-up from the app (§4.4). |
| Handoff and `padsync://` links (planned in `docs/native-app-plan.md`, §7) need a Mac app to land on. | | The app registers the scheme and continues `NSUserActivity` from the iPad. |

## 3. Shape

```
┌──────────── padSync.app (mac/) ─────────────────────┐
│ AppDelegate: menus, links, Handoff                   │
│  ├─ MainWindowController: one window, parks itself   │
│  │    └─ WebController: WKWebView on PADSYNC_HOST    │  every screen, as in a browser
│  │         message handler "padsyncMac"              │
│  │         window.padsyncMac = { version, awake }    │
│  ├─ Notifier: notifications, Dock badge              │
│  └─ BridgeMenu: the bridge in the menu bar           │
└──────────────────────────────────────────────────────┘
```

- **Project**: `mac/project.yml` for [XcodeGen], like `ios/`, with `Config/Base.xcconfig`
  (`PADSYNC_HOST`, bundle id `com.weiheng.padsync.mac`) and a gitignored `Config/Local.xcconfig`
  (a signing team, needed only for Handoff). AppKit, Swift 6, macOS 15 or later, not sandboxed (it
  runs the bridge's set-up). Without a team it's signed to run on this Mac only, and doesn't expire.
- **Its own message handler, `padsyncMac`.** The first draft reused the iPad app's `padsync`
  handler with a `platform` field. Building it showed why not: the web app reads that handler as
  "inside the iPad app" in a dozen places (`openNotebookNative`, `nativeStore`, the cards bridge),
  each of which would have needed a platform check, and a missed one would open notebooks in a
  native editor the Mac doesn't have. A separate handler (`src/lib/mac-app.ts`) leaves every iPad
  path untouched; `tests/mac-app.test.ts` checks the two are never confused.
- **No shared Swift package.** The only logic both apps need is the Handoff activity's type and keys,
  three strings; each side has them (`ios/PadSync/Notebook/Handoff.swift`,
  `mac/PadSyncMac/App/Links.swift`) with a test on each side. A package beside
  `ios/Packages/PadModel` would cost more than it shares, and that package is being built on the
  native-app branch.
- **Web side**: `src/lib/mac-app.ts` (telling the app is there, notifications, the badge, finished
  replies, the card count), `pageAwake()` in `src/lib/native.ts`, `src/components/MacApp.tsx`.

## 4. Design decisions

### 4.1 Keeping the page awake

**Measured in phase 0** (§7): a `WKWebView` on macOS 27 with a test page, a WebSocket pushed every
500 ms and a 250 ms timer chain.

| Window | `visibilityState` | Timers | Frames | Socket |
| --- | --- | --- | --- | --- |
| In front | visible | as asked | 60–85 /s | on time |
| Minimised, covered or app hidden, first ~4 min | hidden | 1 /s at most | none | on time, never closed |
| Minimised, after ~4 min | hidden | gaps up to 11 s | none | messages held, then delivered in a burst when shown |
| Covered, private occlusion switch off | visible | as asked | 60 /s | on time |
| Minimised or app hidden, switch off | hidden | as minimised | none | as minimised |
| **Parked** (see below), 5 min | visible | 1 /s after the first minute, no long gaps | ~30 /s | on time |

App Nap made no difference (WebKit's page process is throttled on its own), and the JavaScript the
app runs in the page always answered within milliseconds.

**Decided:**

1. **The page keeps its socket while hidden, in the app.** `src/lib/sync-socket.ts` closes the
   socket when the page is hidden; WebKit wouldn't. A new `pageAwake()` in `src/lib/native.ts`
   (`pageShown() || keepAwake()`, where `keepAwake()` is true only in the Mac app) gates the socket,
   the sync engine's polling, the course-job poll and the chat's polls and live updates.
   `pageShown()` keeps gating visual work, and publishing chat focus to the iPad still needs the page
   really visible, so the iPad never says "reply on your Mac" to a Mac nobody is looking at. In a
   browser and in the iPad app nothing changes.
2. **The app parks its window instead of minimising or hiding it.** Minimise (the button and ⌘M),
   Hide (⌘H) and closing the window make it fully transparent and click-through (`alphaValue = 0`,
   `ignoresMouseEvents`), take it out of the Window menu and the window cycle, and tell the page it is
   covered (the existing `padsync-native-cover` event and `padsyncCovered`, as the iOS app does under
   a notebook), so it stops its visual work. Clicking the Dock icon, the menu-bar item or a
   notification brings it back instantly, already up to date. Without this, a Mac minimised for
   more than a few minutes would hold the iPad's ink and the AI's reply until shown. The cost: no
   genie animation or Dock thumbnail, and ⌘Q is the only way to stop the page. Parking in full
   screen leaves full screen first. The app also holds a `ProcessInfo` activity for its own timers.
3. **Occlusion detection off** (`_setWindowOcclusionDetectionEnabled:`, private): another window
   over padSync shouldn't throttle it either. If a macOS update removes it, the app still works, and
   covered windows fall back to the minimised behaviour above. The app checks `responds(to:)` first.
4. **Chat polling stays.** At 1 /s while parked it's slower than 0.6 s but fine for a window nobody
   is reading; it speeds up when shown.

### 4.2 Notifications

The page posts `{ type: "notify", kind, id, title, body, path? }` **only when the window doesn't have
the keyboard**: the app keeps `window.padsyncMacFocused` current and fires `padsync-mac-focus`.
Three kinds, from three places:

- `reply`: a reply in the open chat finished or failed (`finishedReplies`, from `useChat.ts`); one
  someone stopped isn't announced, nor are replies that were already done when the chat opened;
- `notice`: background work finished, through `showNotice` in `course-jobs.ts`, the stream that
  course jobs, card drafts and imports already report through;
- `cards`: more cards are waiting for approval than before (`MacApp.tsx`).

The app accepts only those kinds and a `path` only on this site. Clicking a notification brings the
window back, at `path` if there is one (`padsyncNavigate`). The Dock badge is the number of cards
waiting for approval, sent only when it changes.

### 4.3 Audio and microphone

`mediaTypesRequiringUserActionForPlayback = []`, and `WKUIDelegate`'s media-capture decision is
granted for `PADSYNC_HOST` only (macOS still asks once, for the app; `NSMicrophoneUsageDescription`
says why). The check measures the step of dialogue latency the app changes, `client.audio_start`
(`09-chat-and-voice.md`): from `play()` to sound, in the app and in a WebKit browser (§8). The rest
of a dialogue turn (speech recognition, the model, speech synthesis on the bridge) runs the same code
whether the page is in the app or a tab.

### 4.4 The bridge

The bridge stays Node and stays a launchd agent: it must run when no window is open, and its
sandboxing review applies unchanged. The app only **shows and steers** it:

- status from `node bridge/padsync-bridge.ts status --json` (added: running or not from
  `launchctl print`, the token's check, the AI tools and logins found; no token is printed), every
  minute and when the menu opens;
- **Set up**: the app makes a device token through the signed-in page (the same API Settings uses)
  and passes it on stdin to `setup`, then runs `install`, so nothing is pasted (`Bridge.setUp`);
- **Restart** (`launchctl kickstart -k`) and **Open log**.

Where the bridge is comes from the installed agent's plist, which names Node and the script; before
it's installed, the padSync folder is chosen once and remembered in the app's defaults (the app isn't
sandboxed, so a plain path does; the first draft's security-scoped bookmark isn't needed).

### 4.5 Offline

A service worker registers in a `WKWebView` on macOS with no extra configuration: in phase 0 on a
local address, and again on `p.siew.dev` with the built app, where it installs the build's cache and
controls the page. The app keeps the web app's offline behaviour; the end-to-end check confirms it
on every run.

## 5. Phases

Every phase is done. *Checked* says how; §8 has the results.

**0. Spike.** Measured hidden, minimised, covered and parked windows (§7). Decided §4.1 and §4.5.

**1. The window.** `mac/` project, the web view signed in through the page, menus (⌘1 Library, ⌘2
Cards, ⌘3 Cards to Approve, ⌘4 and ⌘, Settings, ⌘R reload, ⌘[ ⌘] back and forward, page zoom,
standard Edit and Window menus), the window's place remembered, the `padsyncMac` handler, links to
other sites in the default browser, downloads to Downloads, file pickers, `alert`/`confirm`/`prompt`.
*Checked*: `check:devices` passes in Chromium; the end-to-end check opens the notebook in the app,
signed in, with nothing of the iPad app switched on; the offline copy installs (locally and on
`p.siew.dev`); unit tests for download names and page notices.

**2. Awake.** §4.1. *Checked*: `check:mac-app` parks the window for 10 minutes, then the iPad draws:
the stroke reaches the parked app within a second, with no catch-up when it's shown; a reply streams
into the parked window. `check:devices` (the browser tab) still passes.

**3. Notifications and badge** (§4.2). *Checked*: `tests/mac-app.test.ts` (when the page notifies,
finished replies, the card count, the badge sent only on change); `check:mac-app` sees the parked app
ask for a reply notification and a cards notification, and the Dock badge count a card proposed on
another device.

**4. Audio** (§4.3). *Checked*: `check:mac-app` plays real audio with no click while parked and
while shown, and compares its start with a WebKit browser.

**5. Bridge status and set-up** (§4.4). *Checked*: `check:mac-app` sets up a bridge from nothing
through the app's own set-up path (its config in a throwaway folder, `install` skipped so this Mac's
real agent is untouched), then revokes the token the way Settings does, and the status reads "Bridge
token rejected"; `tests/bridge-lib.test.ts` (`launchdState`) and the app's unit tests (reading
`status --json`, the plist, health in order of what to fix first).

**6. Links and Handoff.** `padsync://notebook/<id>?section=<id>`, `padsync://open?path=…` and the
screens; `NSUserActivity` published by the iPad app's editor and continued here. *Checked*:
`check:mac-app` opens `padsync://cards` and a notebook at a page through the app's own URL handler;
unit tests on both sides (the Mac's `Links`, the iPad's `HandoffTests`, run in the simulator).

**7. Docs.** *The Mac app* chapter (`docs/developer/06-mac-app.md`), the philosophy's desktop
section, the overview's five programs, the web app's and bridge's chapters, testing and history,
`mac/README.md`, `AGENTS.md`, the two-device README, CI (a `mac` job; Mac-only changes don't deploy).

## 6. Decisions

- **The app is the main way to use padSync on the Mac; the browser tab stays supported.** The app
  is what the guide documents for everyday work, and new Mac-only conveniences land there first.
  The tab must keep working for everything the web app does today: the two-device harness runs in
  Chromium, and anything the app adds is an addition (through `src/lib/mac-app.ts`, which does
  nothing in a browser), never a requirement. A change that works only in the app needs a fallback, or a stated reason, in the tab.
- **One window**, for now; the side panel already splits the screen.
- **Parking** instead of minimising (§4.1, 2): the recommendation after phase 0, built when the owner asked for the plan to be carried through. Undoing it is one class (`ParkingWindow`) and the Hide and Close actions.

## 7. Phase 0 findings

A single-file AppKit app with a `WKWebView` (not kept) loaded a test page from a local server. It
went through each state for 15 s, then the private occlusion switch was turned off and the states
repeated, then 5 minutes minimised; a second run held 5 minutes parked. Each second the app read the
page's counters: timer ticks and the longest gap between them, animation frames, socket messages,
completed polls.

- Hiding never closed the socket, and never stopped messages for the first few minutes. Our own code
  closes it (§4.1, 1).
- Hidden pages get WebKit's 1 /s timer limit at once, and much heavier throttling after about four
  minutes, when socket messages also stop being delivered until the page is shown.
- The private switch counts only occlusion; a minimised window or a hidden app is still hidden.
- A transparent, click-through window counts as visible and avoids the heavy throttling.
- A service worker registered without any app-bound-domain setting. `getUserMedia` exists;
  microphone permission wasn't tested (it needs a person to answer the prompt). The autoplay check
  was inconclusive (the test sound's `play()` never settled), so phase 4 tests it with real audio.

[XcodeGen]: https://github.com/yonaskolb/XcodeGen
