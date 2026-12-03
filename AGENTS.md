<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Checking changes across devices

padSync runs on an iPad (the native app in `ios/`) beside a Mac (this web app). Anything that
crosses devices (following, the side panel keeping up with the iPad, chat hand-off, synced
settings) must be checked with two signed-in devices against a local Worker:
`scripts/two-device/README.md`, `npm run check:devices`. Guest mode syncs nothing, so it can't
show these.
