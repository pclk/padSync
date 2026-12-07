# padSync

Apple Pencil notes on the iPad that show up live on the Mac, ready to hand to Claude, Codex or
Antigravity. No AirDrop, no exporting, no PDF round trip.

- **iPad**: a native app (or the web app added to the Home Screen) for writing. Works fully offline
  and syncs when back online.
- **Mac**: the Mac app (or the same web app in a browser), with a side panel that follows what the
  iPad is on, a full chat with the AI running on your Mac, course pages, flashcards and spoken
  dialogue. The app keeps listening while its window is put away, and adds notifications, a Dock
  badge and the bridge in the menu bar.

## Documentation

The developer guide explains how everything works: the data model, sync, the web and iOS apps, the
Worker, the Mac bridge, the course pipeline, studying, testing and deployment.

- In the app: **`/doc`** (Settings → Troubleshooting → Developer guide), with explanations of
  technical terms on hover.
- In the repository: [`docs/developer/`](docs/developer/), one Markdown file per chapter.

Other documents: [`ios/README.md`](ios/README.md) (building the iPad app),
[`mac/README.md`](mac/README.md) (building the Mac app),
[`scripts/two-device/README.md`](scripts/two-device/README.md) (cross-device checks),
[`docs/course-generation-plan.md`](docs/course-generation-plan.md) (the current plan) and
[`docs/accessibility-review-checklist.md`](docs/accessibility-review-checklist.md).

## Development

```bash
npm install
npm run dev        # http://localhost:3000, the web app alone ("Local only")
npm run build      # the web app's static files to out/
cd worker && npm ci && npm run dev   # the whole app on a local Worker, serving the last build
npm test           # vitest: the app, the bridge (end to end), and the Worker's API in-process
npm run typecheck  # app + bridge + worker
npm run lint
```

Setting up a deployment, the Mac bridge and the iPad app are covered step by step in the guide:
*The Worker → Setting up a deployment from scratch*, *The Mac bridge and AI jobs → Installing and
running the bridge*, and *The iOS app → Building and installing*.
