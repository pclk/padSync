## Checking changes across devices

padSync runs on an iPad (the native app in `ios/`) beside a Mac (this web app, in the Mac app in
`mac/` or a browser tab). Anything that crosses devices (following, the side panel keeping up with
the iPad, chat hand-off, synced settings) must be checked with two signed-in devices against a local
Worker: `scripts/two-device/README.md`, `npm run check:devices`. Guest mode syncs nothing, so it
can't show these. Changes to the Mac app, `src/lib/mac-app.ts` or anything `pageAwake()` gates also
need `npm run check:mac-app` (it opens a window on the Mac). The browser tab stays supported: a
change that works only in the app needs a fallback in the tab, or a stated reason.
