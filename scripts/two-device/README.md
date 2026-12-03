# Two-device checks

padSync is used as an iPad (native app) beside a Mac (the web app). Following, the side panel keeping
up with the iPad, chat hand-off and settings that sync can only be checked with **two signed-in
devices syncing through a Worker**. Guest mode syncs nothing, and writing presence rows by hand
skips the sync that breaks. These scripts run a desktop "Mac" and a touch "iPad" (the web editor,
which writes the same presence, chat and dialogue rows as the native app) against a local Worker.

## Run

1. Once: `worker/.dev.vars` with test secrets (gitignored; never the real ones):

   ```
   SYNC_SECRET="local-sync-secret-for-testing-only"
   SESSION_SECRET="local-session-secret-for-testing-only"
   GITHUB_CLIENT_SECRET="unused"
   ```

   and a Chromium: `npx playwright install chromium` (or set `CHROME` to one).
2. `npm run build`, then in `worker/`: `npx vite dev --port 8787 --strictPort` (local Durable Object
   and R2 under `worker/.cloudflare`, nothing remote). It serves `out/` as it is on disk, so rebuild
   after changes; no restart needed.
3. `npm run check:devices` (or `node scripts/two-device/check.mjs`). Each check prints ✓ or ✗, and
   the exit code is non-zero if any fails. Screenshots go to the folder printed at the end
   (`SHOTS=<dir>` to choose). `HEADED=1` shows the browsers.

Both devices get fresh profiles each run: a kept profile keeps padSync's service worker, which
serves the build it installed until every tab closes.

## Writing more

`devices.mjs` gives `devices()` (the two pages, signed in), `importFile`, `until` and
`sectionOnScreen`. Drive the iPad page as the iPad (scroll it, prompt from it) and assert on the
Mac page, or the other way round. Not covered: the native app itself (Pencil, PencilKit, its own
sync client) and the Mac bridge (AI replies, lecture playback); use the iOS simulator and a real
bridge for those.
