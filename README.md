# padSync

Apple Pencil notes on the iPad that show up live on the Mac, ready to hand to Claude or ChatGPT.
No AirDrop, no Handoff, no PDF round trip.

- **iPad**: a PWA you add to the Home Screen. Landscape, sized to the 13" iPad Pro (1376 px wide),
  continuous sections instead of fixed pages. Works fully offline and syncs when back online.
- **Mac**: the same app in a browser, with a side panel that follows what the iPad is on, copies a
  section as an image or as question text, shows per-section activity, and reveals hidden solutions.

## Setup (Cloudflare)

Everything runs in one Cloudflare Worker (`worker/`): the static frontend (a Next.js export), the
API, and one Durable Object per user that holds the notebooks, chats, jobs, prefs and device tokens
in its own SQLite database. PDFs live in an R2 bucket. Each device keeps one WebSocket to its room:
a push goes up the socket, and the rows it wrote go straight down every other device's socket, so
nobody polls. A device without a socket uses `POST /api/sync`, which reaches the same room. A new
device, or one more than 20,000 changes behind, catches up from `GET /api/sync/snapshot` instead:
a few gzipped replies of up to 16 MB, without deleted ink when it starts empty, then syncs as usual.

1. Install the Worker's tools (the `cf` CLI among them) and create the R2 bucket:
   `cd worker && npm ci && npx cf r2 buckets create padsync-files --location-hint apac`.
2. Create a GitHub OAuth app (GitHub → Settings → Developer settings → OAuth Apps → New):
   homepage `https://<your-domain>`, callback `https://<your-domain>/api/auth/github/callback`.
   Put its client id in `GITHUB_CLIENT_ID` in `worker/cloudflare.config.ts`, with your domains in
   `domains` and your GitHub login in `ALLOWED_GITHUB_LOGIN` (the only account allowed in).
3. Write the secrets to a JSON file kept outside the repo (a password manager is a good home):

   | Name | Value |
   | --- | --- |
   | `SYNC_SECRET` | random, e.g. `openssl rand -base64 32`; signs socket tickets and admin calls |
   | `SESSION_SECRET` | random; signs the session cookie and PDF URLs. Changing it signs every device out |
   | `GITHUB_CLIENT_SECRET` | from the OAuth app |

   The Canvas check reads `CANVAS_TOKEN` and `CANVAS_TOKEN_EXPIRES` (e.g. `2026-12-16T00:00:00+08:00`;
   NUS caps tokens at 30 days). To use it, declare them as secrets in `cloudflare.config.ts` and add
   them to the file.

4. Build and deploy: `npm ci && npm run build`, then
   `cd worker && npm ci && npm run deploy -- --secrets-file <file>`.
5. On the iPad: open the site in Safari → Share → *Add to Home Screen*, open it from there, and
   tap *Sign in with GitHub* on *Settings*. Do the same in the Mac browser.

Without a sign-in the app still runs and stores everything on the device ("Local only").

### Direct PDF import

Choose **Import PDF** on Library, or drop a PDF there. Each page becomes an annotation section; Ask
AI and copied section images include the original page. Maximum 100 MiB. Parts upload to, and the
PDF downloads from, short-lived URLs the Worker signs; the bytes sit in R2 and cache on each device
after first open for offline use. Design and validation: [docs/pdf-import-2026-11-17.md](docs/pdf-import-2026-11-17.md).

### Moving off Vercel and Neon

`worker/scripts` holds the one-off scripts that copied the Postgres data into the room
(`import-from-neon.mjs` for notebooks, `migrate-from-neon.mjs` for tokens, prefs, jobs and chats)
and the PDFs into R2 (`migrate-pdfs.mjs`). They call the Worker's `/admin/*` paths with a server
token signed with `SYNC_SECRET`, and can be removed once Neon is gone.

## Using it

| Action | iPad | Mac |
| --- | --- | --- |
| Write | Apple Pencil (fingers never ink) | mouse / trackpad |
| Scroll / zoom | one finger / two-finger pinch | scroll / pinch |
| Undo / redo | two-finger tap / three-finger tap (changeable in Settings → Touch gestures) | ⌘Z / ⇧⌘Z |
| Tools | toolbar | `P` pen, `H` highlighter, `E` eraser, `L` lasso, `T` text |

Sections grow as you write near the bottom. Lasso to move or delete strokes. Text boxes accept
`$LaTeX$`.

## Ask AI from padSync (Mac bridge)

The side panel's **Ask AI** box queues your question with a bundle of files: by default the whole
notebook as `notebook.md` (Markdown + LaTeX), `notebook.json` (padSync format, with ids), a PNG
render of each section (your handwriting) and embedded images. **What to send** narrows it: pick
sections, send only a selection (highlighted text and/or lassoed ink), only recently changed
sections, or turn off renders, typed notes, hidden solutions or images. The size and token estimate
is always shown, and **Preview** lists exactly the files that will go. A small bridge on your Mac
picks the job up, writes the files to a private temp folder, runs **Claude Code** or **Codex**
locally (on your subscription) to read them with its own tools, and streams the answer back. With
*let AI edit a copy* on, the agent writes changed copies to `out/`; they come back with the answer,
and a returned `notebook.json` can be reviewed and applied section by section. Jobs asked while the
Mac is off wait until the bridge comes back. Design: [docs/context-control-2026-11-17.md](docs/context-control-2026-11-17.md).

1. padSync → *Settings* → *Device tokens* → **Create token**, then copy it.
2. On the Mac, in this repo (Node ≥ 22.18; `claude` and/or `codex` logged in):

   ```bash
   pbpaste | node bridge/padsync-bridge.ts setup --server https://p.siew.dev
   node bridge/padsync-bridge.ts install   # runs in the background via launchd, starts at login
   node bridge/padsync-bridge.ts status    # check agents + token
   ```

   Logs: `~/Library/Logs/padsync-bridge.log`. `uninstall` removes the launchd agent.

**Device tokens** (`worker/src/api/tokens.ts`):
- 256-bit random tokens with a `psd_` prefix. The server stores only their SHA-256, and the
  plaintext is shown once.
- Scoped to `/api/bridge/*`: a token can claim and answer jobs, but it can't sync, read notebooks,
  list jobs, or create or revoke tokens. A request that sends a token to a session-only endpoint
  gets 403, even if it also has a session cookie.
- Revocation takes effect on the next request; a running bridge exits when its token is rejected.
- The bridge reads the token from stdin (never argv), stores it in `~/.config/padsync/bridge.json`
  (mode 600), requires https, and refuses redirects. Agents run in a throwaway directory without
  padSync's credentials in their environment. Claude gets only the `Read` tool and no MCP servers
  (`--tools Read --strict-mcp-config`); Codex runs with `--sandbox read-only`. With *let AI edit a
  copy*, Claude also gets `Glob`, `Grep`, `Write` and `Edit` under `--permission-mode acceptEdits`
  (edits approved only inside the job folder), and Codex runs with `--sandbox workspace-write`.
  *Allow running code* (off by default) adds `Bash` for Claude with Claude Code's sandbox enabled.
- Limits: this is tool restriction, not filesystem isolation. A read-capable agent can still
  read files your user can (including the bridge config), and two processes sharing one token
  aren't told apart. See [docs/bridge-review.md](docs/bridge-review.md).
- Cookie-authenticated writes are also refused when `Origin` is another site (CSRF hardening).

### Lectures (Lectern through the bridge)

The bridge also serves the lecture library that [Lectern](../lectern) builds (`~/Lectern/library`), so the
side panel's **Lecture** tab can play the recordings on any device, with Lectern's skipped cuts and
pauses, auto speed, karaoke subtitles, chapters, worked examples and transcript (`src/components/lecture/`).
Progress is shared with Lectern's own player through the library's `.lectern-state.json`.

- `brew install cloudflared`, then restart the bridge. It serves the library on `127.0.0.1:4749` and
  opens a Cloudflare quick tunnel (a new `*.trycloudflare.com` address each start), which it reports to
  padSync (`/api/bridge/lectern`); the Lecture tab finds it by itself. For a fixed address, create a
  named tunnel (`cloudflared tunnel login`, `cloudflared tunnel create lectern`,
  `cloudflared tunnel route dns lectern lectern.siew.dev`) and add
  `"lectern": { "tunnel": { "name": "lectern", "hostname": "lectern.siew.dev" } }` to `bridge.json`.
  `"lectern": false` turns it off; `library` and `port` override the defaults.
- Every request to the library needs a ticket from `/api/lectern` (12 hours, signed with the bridge
  token's SHA-256, which the bridge recomputes), so the tunnel's address alone opens nothing, and a
  revoked token stops the lectures too. Videos stream from the Mac through Cloudflare's network and
  aren't stored there.

### Course sources and study pages (the pipeline)

A library folder can be a course (its **Sources** page): **Update sources** has the bridge scan
`~/padSync/Courses/<code>/` (after downloading from Canvas, if linked), and **Study pages** turns
the files into the weekly Overview and Reference notebooks, filed under a concept tree drafted from
the syllabus. The AI picks passages; the bridge checks each quote is really in the file. Course
events go to Google Calendar. Set-up (Canvas token, calendar sign-in) and how it works:
[docs/sources.md](docs/sources.md), [docs/pipeline.md](docs/pipeline.md).

## Architecture

```
iPad PWA ─┐                         ┌─ Mac browser (side panel, follow iPad)
          │  IndexedDB (Dexie): entities + event log, works offline
          └──── WebSocket: push dirty, pull since cursor, ────────┘
                 rows from other devices pushed straight down
                          │
      Cloudflare Worker (p.siew.dev) ── static frontend, API
          └── Durable Object per user (SQLite: notebooks, chats, jobs, prefs, tokens) · R2 (PDFs)
```

- **Entities** (`notebook`, `section`, `stroke`, `textbox`, `presence`) are small JSON docs stamped
  with a hybrid logical clock; last writer wins per entity. Nothing is hard-deleted.
- **Strokes** keep every input sample: x, y, pressure, altitude, azimuth, ms offset (`src/lib/types.ts`).
- **Events** are an append-only log (strokes, erases, undo, tool changes, section focus, zoom,
  visibility, copies) for analytics and AI review.
- **PDF export** (shipped): a notebook from the editor's side panel (`src/components/SidePanel.tsx` →
  `sectionsPdf`) and one or more from the library (`src/components/Library.tsx` → `notebooksPdf`),
  both in `src/components/PrintNotebook.tsx`: each section is rendered off screen one at a time,
  ink painted from the database, and written as a JPEG page by `buildPdf` (`src/lib/pdf-export.ts`).
  Raster pages, not vector; printable study packets are planned (implementation sequence step 44).
- **Ink**: `perfect-freehand` outlines, cached `Path2D`, tiled canvases per section that mount
  only near the viewport, and one overlay canvas for the in-progress stroke (coalesced and
  predicted pointer events).

## Roadmap

- Canvas import: list courses and files, then pull lecture PDFs, slides and problem sheets.
- PDF excerpt cropping with `pdf_crop` blocks (whole-page PDF notebooks are supported).
- Remote MCP server (`/api/mcp`) so Claude Code / Codex can read the current section and import payloads.
- Timed tests.

## Development

```bash
npm install
npm run dev        # http://localhost:3000, the frontend alone ("Local only"); from the iPad via your Mac's LAN IP
npm run build      # static export to out/
cd worker && npm ci && npm run dev   # the whole app on the Worker, locally, serving the last build
npm test           # vitest: the app, the bridge (end to end), and the Worker's API in-process
npm run typecheck  # app + bridge + worker
npm run lint
```
