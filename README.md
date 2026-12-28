# padSync

Write on the iPad, follow the page and ask questions on the Mac, then review
cards, capture material or manage Mac jobs on the iPhone. Notebook edits save on the device.
Signed-in clients sync through a Cloudflare Worker. A separate bridge on the
Mac runs AI and course jobs using the tools installed there.

## Start here

Read the [developer guide](https://p.siew.dev/doc#md-overview) online or
choose **Help → Help and Developer Documentation** in the Mac app for the
bundled copy. The browser guide includes definitions and a glossary.
The [source chapters](docs/developer/) are organised by responsibility.

| Task | Start with |
| --- | --- |
| Understand the system or plan a change | [Overview](docs/developer/01-overview.md) and [device roles and priorities](docs/developer/00-philosophy.md) |
| Trace an edit across devices | [Data model](docs/developer/02-data-model.md), [sync](docs/developer/03-sync.md) and [the Worker](docs/developer/07-worker.md) |
| Work on a client | [Web app](docs/developer/04-web-app.md), [ink](docs/developer/05-ink-and-editor.md), [iPad and iPhone](ios/README.md) or [Mac](mac/README.md) |
| Set up the AI or trace a slow answer | [Mac bridge](docs/developer/08-bridge.md) and [chat and voice](docs/developer/09-chat-and-voice.md) |
| Follow a file into a study page or card | [Course processing](docs/developer/10-courses-and-pipeline.md) and [studying](docs/developer/11-studying.md) |
| Automate a course from chat, an MCP client or a script | [Course access, commands and unattended updates](docs/developer/10-courses-and-pipeline.md#let-an-ai-work-on-a-course) |
| Verify and ship | [Testing and operations](docs/developer/12-testing-and-operations.md), [two-device setup](scripts/two-device/README.md) and [accessibility review](docs/accessibility-review-checklist.md) |
| Understand an older design or maintain this guide | [History and decisions](docs/developer/13-history.md) |

## Run locally

Use Node 26.12 or newer on the 26.x line and run these from the repository
root. The Worker has its own lockfile.

```bash
npm ci
npm ci --prefix worker
npm run dev
```

Open [the local guide](http://localhost:3000/doc) or [try the web app in
guest mode](http://localhost:3000/?guest=1). Guest data stays in that
browser. For sign-in and API work, create the local test configuration
in the [two-device setup](scripts/two-device/README.md), run `npm run build`,
then `npm run dev --prefix worker`. The Worker serves the last build.

## Check a change

```bash
node .claude/skills/verify/scripts/verify.mjs --run
```

This typechecks, lints, runs the unit tests that import the changed files and
compiles the app they belong to. It lists the device checks that cover those
files. Run one by name, such as `--run --only dev:ink`, if the change alters
what it tests. The two-device scenarios use two signed-in browser profiles. The Mac and iOS guides describe the native checks.
