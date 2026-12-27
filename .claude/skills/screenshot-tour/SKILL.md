---
name: screenshot-tour
description: Take real screenshots of padSync screens on each device — the native app in iPad and iPhone simulators, the web app at the Mac window size and as a touch iPad — against a local Worker with seeded data, and gather them into one HTML contact sheet. Use when the user asks to "show me screenshots", "take real screenshots of your outputs and put them in an html", wants to see a UI change, or before/after a UI redesign; reviewers in the panel skill use it too.
---

# Screenshot tour

```bash
T=.claude/skills/screenshot-tour/scripts/screenshot-tour.mjs
node $T --devices ipad-sim,iphone-sim,mac --screens library,notebook,cards
node $T --devices mac,ipad-web --screens library,notebook,settings,sources --out /path/to/dir
```

- **Devices:**
  - `ipad-sim`: the native app on a 13-inch iPad Pro simulator.
  - `iphone-sim`: an iPhone 18 Pro simulator.
  - `mac`: the web app at the Mac app's window size, 1512×945.
  - `ipad-web`: a touch iPad browser.
- **Screens:**
  - web: `library`, `notebook`, `cards`, `sources`, `settings`, `doc`, `pencil-lab`
  - native: `library`, `notebook`, `cards`, `capture`. Other screens open on the Mac by design (its role in `docs/developer/00-philosophy.md`) and are reported as skipped.
- With a native device, the three-store harness provides the Worker, the proxies and the Mac browser, and the iPad makes a notebook with ink, so the notebook screens aren't empty. Web-only tours import a one-page PDF into a private Worker. `sources` seeds a course (`tourCourse` in `tour-lib.mjs`) and opens its Sources. Nothing touches production or another session's `serve:devices`.
- A native picture is taken only when it shows the app: the iPad stays open until its ink is on the Worker, the iPhone's shots wait for that ink to arrive, and a shot with a system alert over the app fails instead of being saved.
- The web screens show the **last `npm run build`**. Rebuild first if the change you want to see is in `src/`. The native screens use the harness's Debug build of `ios/`, rebuilt as needed.

Output: one PNG per device and screen, plus `tour.html` (grouped by screen, light and dark), in `--out` (or a temp folder named in the JSON).

## Rules

- **Look at every PNG** (Read it) before describing it. Describe only what's visible.
- To show the user: `html_preview` the `tour.html` path and `html_render` it. To share it with others, publish an Artifact from it (the images must be embedded or uploaded as assets; see the Artifact tool).
- For before/after: run once on the old build (`git stash` isn't safe in this shared checkout, so use a worktree of the old commit with `PADSYNC_REPO=<worktree>`), then once on the new one, and put the two `tour.html` folders side by side.
- The real Mac app (not the browser) needs `npm run check:mac-app`'s window. This tour uses Chromium at the same size and calls it `mac`. Say so if the difference matters, for example for the Mac app's native menus or notifications.
