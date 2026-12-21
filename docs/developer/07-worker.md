# The Worker

The Cloudflare [[Worker|worker]] serves the site and API at `p.siew.dev` and
`sync.siew.dev`. `worker/cloudflare.config.ts` binds static assets, one
[[Durable Object|durable-object]] per account and an [[R2|r2]] bucket.
The Worker queues jobs and relays results. The Mac runs AI commands and processes course files.

## How a request is handled

```
request ─▶ Worker fetch (worker/src/index.ts → handleWorkerRequest in room.ts)
             ├─ /health                         → {"ok": true}
             ├─ /import, /prompt                → redirect to /
             ├─ /ws, /bridge   (socket upgrade, with a ticket)  ─▶ the user's room
             ├─ /admin/*       (server token)                    ─▶ the user's room
             ├─ /api/*         router.ts: who is calling? then ctx.room(area, op, args)
             └─ anything else  → the static files in out/
```

Only the paths in `runWorkerFirst` (`/api/*`, `/health`, `/ws`, `/bridge`, `/admin/*`, `/import`,
`/prompt`) run Worker code. Everything else is answered by Cloudflare's static asset handling
directly, with `auto-trailing-slash` (so `/notebook` serves `notebook.html`, whatever its query
string) and the app's 404 page for unknown paths. Static files are cheap and fast; Worker code runs
only where it's needed.

### One room per account

Each account's shared database lives in its **[[room]]** (class `SyncRoom`), addressed by
name: `env.SYNC.idFromName(login)`, with a location hint of `apac` so it is created near the user.
padSync admits a single GitHub account (`ALLOWED_GITHUB_LOGIN`), so in practice there is one room.

API routes don't touch the room's database directly. A route runs in the Worker, checks the caller,
then calls an operation inside the room over [[RPC|rpc]] (`ctx.room(area, op, args)`). The operation
can make related SQLite changes in a synchronous transaction. File writes to
R2 happen separately. Uploads use recorded states so the room can tell whether a
file is ready after an interruption.

## Inside the room

`SyncRoom` (in `index.ts`) is a thin wrapper around `RoomCore` (`room.ts`), which holds all the
logic. `RoomCore` receives everything it depends on as arguments: the SQL database, a way to run a
transaction, the clock, a way to send to sockets. In production those are Cloudflare's; in tests
they are Node's built-in SQLite (`node:sqlite`) and plain functions. That's why the whole API can be
tested in-process with [[Vitest|vitest]] without Cloudflare.

### Sockets and hibernation

![The bridge gets a wake-up over its socket and uses HTTP to claim the job and submit results. Device sync uses a separate socket.](figures/room-channels.svg)

The room accepts two kinds of [[WebSocket|websocket]]:

- **Device sockets** (`/ws`): every open copy of the app. They carry sync exchanges, receive `rows`
  pushed after other devices' changes, and relay live [[frame]]s.
- **The bridge socket** (`/bridge`) receives job wake-ups. A bridge can send
  `page_callout` frames to devices. It uses authenticated HTTP for claims and results.
  Device sync messages are refused on this socket.

A native app can request an additional iPad or Mac tag when connecting to
`/ws`. The room issues a `nearby` message with temporary pairing credentials
only to a single pair of these sockets. Changes in membership tell the iPad
when to keep sending previews for other clients. The bridge cannot join a
pair. See [Sync](#md-sync) for the direct connection.

Sockets are tagged `device` or `bridge` when accepted, so the room can send to one group. They use
[[hibernation]]: between messages, the room can be removed from memory while sockets stay connected,
and Cloudflare wakes it when the next message arrives. A plain `"ping"` is answered `"pong"` by the
platform without waking the room at all.

### The database schema and migrations

Each area of the API lists its tables (`schema`), which together form version 1 of the room's
database. Any later change to a table that existing rooms already have is a numbered
[[migration]] in `worker/src/schema.ts` (an `alter table`), never an edit to the original
`create table` statement, which existing rooms would never run again. Applied versions are recorded
in `schema_migrations`, so waking an up-to-date room costs a single read.

### Housekeeping

Every 6 hours (`HOUSEKEEPING_INTERVAL_MS`), on the next request, each area's `housekeeping` runs:
deleting finished jobs' uploaded inputs, abandoned uploads, expired revisions and similar. It is
bounded, so one housekeeping pass can't make a request slow.

## The API, area by area

`worker/src/api/areas.ts` lists the areas. Each area is a module with `schema` (its tables), `ops`
(functions that run inside the room) and `routes` (HTTP handlers that run in the Worker). Adding an
area requires registering it here. Provide a migration for existing rooms as well.

| Area | Its tables | Its routes |
| --- | --- | --- |
| `account` | `user_prefs`, `sync_config`, `sync_settings` | Sign-in (`/api/auth/github`, `/callback`, `/logout`), `/api/status`, preferences (`/api/prefs`), sync (`/api/sync`, `/api/sync/ticket`, `/api/sync/snapshot`, `/api/sync/live`), timing (`/api/sync-config`) |
| `nativeAuth` | `native_auth_txn`, `native_auth_grant`, `native_session` | Native sign-in, exchange, listing and revoking sessions under `/api/auth/native/`. |
| `artifacts` | `layout_artifacts` | Producer and readiness for a printed page revision. `/api/artifacts/:rev` and its `/pdf` route read the files from R2. |
| `tokens` | `device_tokens` | List, create and revoke bridge tokens (`/api/tokens`) |
| `files` | `notebook_pdfs`, `notebook_pdf_parts` | PDF upload and download (`/api/pdfs`, `/parts/:n`, `/file`, `/import`) |
| `jobs` | `jobs`, `job_inputs`, `chat_input_parts`, `job_subtasks`, `pipeline_artifacts`, `job_rev` | Create, list, read and cancel jobs, upload inputs, record latency traces, stop a sub-agent |
| `chat` | `chat_threads`, `chat_files` | Threads, turns, regenerate, edit, fork, the model catalog, prices, usage |
| `bridge` | `lectern_hosts`, `account_usage` | Everything the Mac bridge calls: claim, update, inputs, sub-agent cards, follow-ups, model catalog, plan usage, lecture address, its socket ticket |
| `history` | (uses `entity_revisions`) | A page's history (`/api/notebooks/:id/history`) |
| `migrate` | — | The one-off `/admin/*` import paths used to move data off the old Postgres database |

The sync store itself (`entities`, `events`, `meta`, `entity_revisions`, `room_meta`) is in
`worker/src/core.ts`; see [Sync](#md-sync). `entity_revisions` keeps the version each write
replaces; several edits to one row within 5 seconds keep only the version from before them, so a
note typed key by key doesn't fill the history.

Most API JSON responses use `Cache-Control: no-store`. Immutable layout files
have a separate private caching policy. Use the route definitions in
`worker/src/api/` for exact payloads. The sync cursor, chat revision and pipeline
workspace revision belong to different sequences.

## Who may call what

`worker/src/api/router.ts` selects the caller for each route. The front door
in `worker/src/room.ts` handles socket upgrades and admin requests.

| Caller | Credential | Access |
| --- | --- | --- |
| Browser | `padsync_session` [[session cookie|session-cookie]] | Session routes, subject to account and admin checks |
| Native iPad, iPhone or Mac | `Authorization: Session-Token …` | Session routes with a revocable device session |
| Mac bridge | `Authorization: Bearer psd_…`, a [[device token|device-token]] | Bridge operations, further restricted by job, claim and settings |
| Admin script | `Authorization: Session …` | Administrative operations including migration |
| File transfer | Time-limited signature on the issued URL | The specified part or download |

### Signing in

Sign-in uses GitHub [[OAuth|oauth]]:

1. `/api/auth/github` creates a random one-time *state*, stores it in a short-lived cookie bound to
   this browser, and sends you to GitHub.
2. GitHub sends you back to `/api/auth/github/callback` with a code and the state. The Worker checks
   the state matches the cookie (so nobody can complete someone else's sign-in), swaps the code for a
   GitHub token, reads your GitHub login, and refuses anyone but `ALLOWED_GITHUB_LOGIN`.
3. It sets `padsync_session`, valid for a year, signed with `SESSION_SECRET` using [[HMAC|hmac]]. The
   cookie is `HttpOnly` (scripts can't read it), `SameSite=Lax` and `Secure`.

**Native clients** have their own sign-in flow
(`worker/src/api/native-auth.ts`): `ASWebAuthenticationSession` opens `/api/auth/native/start` with a
[[PKCE|pkce]] challenge; the usual GitHub callback hands the app a one-time code at `padsync://auth`
(never a GitHub code or a session); and `POST /api/auth/native/exchange` swaps the code and its
verifier for a **native session**: a random token, only its hash stored, 30 days, revocable. The
app keeps it in the Keychain (this device only) and sends it as `Authorization: Session-Token …`.
The Mac's Settings list these sessions and can sign one out, which closes its sockets at once.

For [[CSRF|csrf]] protection, a cookie-backed write with a foreign Origin
receives 403. An unsupported authorization header on a session route receives
401. The router does not silently retry that request with a cookie.

### Short-lived tokens

![A client session gets a ticket for /ws. A bridge device token gets a bridge ticket for /bridge. Admin scripts use server tokens.](figures/worker-tickets.svg)

The Worker also signs its own small tokens: base64 JSON plus an HMAC keyed by `SYNC_SECRET` (a
different secret from the session's, so none of them can be turned into a sign-in). Each lasts two
minutes:

- a **[[ticket]]**, fetched with a browser or native session, to open its `/ws` socket (browsers can't
  set headers on a WebSocket, so the ticket travels as a WebSocket subprotocol);
- a **bridge ticket**, fetched by the bridge with its device token, to open `/bridge`;
- a **server token**, used by admin scripts calling `/admin/*` on your behalf.

### Device tokens

The bridge authenticates with a device token (`api/tokens.ts`), created in Settings → Mac bridge
tokens:

- 256 random bits, prefixed `psd_` so it is recognisable if it ever leaks into a log.
- The room stores only its [[SHA-256|sha256]] hash, and the plain token is shown once, when created.
- The token alone cannot perform entity sync. If library search is enabled, the
  bridge can request matching visible text through `POST /api/bridge/jobs/:id/library`
  for a running chat it owns. The room checks the preference, device and current
  claim. This search excludes hidden solutions, audio, ink and image bytes. The
  material a user attaches to a question is a separate input.
- Revoking takes effect on the very next request, and a running bridge exits when its token is
  rejected.
- The bridge's model catalog (which AI logins and models the Mac has) is stored on its token's row.

## Jobs

A [[job]] is a piece of work for the Mac. There are four kinds:

| Kind | What it is |
| --- | --- |
| `chat` | One turn of a chat thread. |
| `ask` | A one-shot question with a file answer: study-record updates, card drafts, practice problems and other features that expect a JSON file back. Also older, per-section questions. |
| `sources` | Scanning a course folder on the Mac. |
| `pipeline` | One step of the course pipeline (concepts, processing, pages). |

### A job's life

![After ten minutes without a heartbeat, run B can reclaim the same job. The new claim makes a late update from run A stale.](figures/job-lease.svg)

1. **Created.** `POST /api/jobs` (or a new chat turn) stores the question and its files. Small files
   travel inline; large ones (lecture PDFs, recordings) are declared up front and uploaded in parts
   with `PUT /api/jobs/:id/inputs` while the job is `uploading` (`src/lib/uploads.ts`).
2. **Queued.** The room wakes the bridge over its socket (`wakeBridge` sends `{t: "jobs"}`).
3. **Claimed.** `POST /api/bridge/claim` selects the oldest runnable job.
   A source scan needs scanning support. A pipeline can use a saved model override.
   Voice input needs transcription support. Earlier active turns block a thread,
   and the bridge reports courses it is already working on. A new [[lease]]
   (`clm_…`) identifies this run even on the same bridge.
4. **Running.** The bridge sends the answer as it streams (`output`, `thinking`, sub-agent cards)
   with `POST /api/bridge/jobs/:id`, and a [[heartbeat]] every few seconds.
5. **Finished.** The last update carries the status and any files the agent returned
   (`resultFiles`). Output is capped at 200,000 characters and thinking at 100,000.

If a bridge goes quiet for 10 minutes (`STALE_AFTER_MS`), the job can be claimed again, with a new
lease. Current clients include the claim id on updates. A stale id is refused.
A network partition can still leave two processes doing the work. Guard result
application against duplicates.

### Course workspaces and job inputs

For a pipeline, `GET /api/jobs/:id/workspace?since=…` reads revised entries from
`pipeline_artifacts`. A signed-in client can post control changes while the job is
queued or running. The bridge publishes through its separate leased route.
`/api/jobs/:id/steps` carries the activity record. Housekeeping retains the
workspace and steps for 30 days after completion. Published notebook entities
have their own lifetime.

Large inputs use `job_inputs` while the job is active. Chat resends and follow-ups
can reuse retained inputs. Attachments can become unavailable. A stored answer
does not guarantee that the original upload can be replayed.

## Chats

A **thread** is a row in `chat_threads`; each **turn** is a `jobs` row with `kind = 'chat'`, a
`thread_id` and a `turn` number. A thread stores its agent and model options, the agent's saved
session (`agent_session`, so the next turn can resume it), whether it's pinned or archived, and a
soft-delete time. Deleting a thread cancels its running turns.

The room increments a job revision when a turn changes. Devices receive a
`chat` notification, sometimes with a compact update. A refresh can request
changes since a revision and always includes active turns. Output and thinking
each have a replacement revision. The Worker sends just the suffix if that
revision matches. If the answer restarted, it sends the replacement. Offsets
count Unicode code points. See [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice).

## PDFs in R2

![A 19 MiB PDF uses two 8 MiB parts and a 3 MiB final part. Completion checks part sizes, total length and the PDF signature.](figures/upload-parts.svg)

`api/files.ts` handles PDF storage in [[R2|r2]]:

- **Keys** are a hash of the login plus a server-made random id, never the file's name.
- **Uploads** use a [[multipart upload|multipart-upload]]. The Worker issues
  [[signed URLs|presigned-url]] for `PUT /api/pdfs/:id/parts/:n` valid for an hour.
  It streams each part into R2 and records the part in the room. Parts are 8 MiB
  except the last. Completion checks part sizes, total length and the PDF signature.
  The client supplies the page count and [[SHA-256|sha256]] fingerprint.
- **Downloads** use a five-minute URL for `/api/pdfs/:id/file`. The Worker supports
  range requests. Clients check the original before caching.
- **Cleanup** can reclaim abandoned uploads after a day. A finished PDF whose
  notebook was deleted or never synced has a 30-day grace period. Completing and
  deleting use separate states to avoid racing each other.

### Printed layout files

A [[layout artifact|artifact]] is separate from an imported PDF. The first producer
claims a layout revision, uploads its vector PDF and geometry, then marks the pair
ready. Competing producers reuse that result. An unfinished claim can be taken
over after two minutes. The limits in `worker/src/api/artifacts.ts` are 24 MiB for
the PDF and 4 MiB for geometry. Keeping these files stable protects old annotations.

## Secrets and configuration

| Name | What it's for |
| --- | --- |
| `SYNC_SECRET` | Signs tickets, bridge tickets and server tokens. |
| `SESSION_SECRET` | Signs the session cookie and PDF addresses. Rotating it invalidates browser cookies and outstanding signed PDF URLs. Native sessions are stored separately. |
| `GITHUB_CLIENT_SECRET` | GitHub sign-in. `GITHUB_CLIENT_ID`, `ALLOWED_GITHUB_LOGIN` and the domains are plain settings in `cloudflare.config.ts`. |
| `CANVAS_TOKEN`, `CANVAS_TOKEN_EXPIRES` | Optional: the Canvas status check in Settings. The bridge has separate Canvas configuration. |

## Setting up a deployment from scratch

1. Install dependencies from the repository root with `npm ci` and
   `npm ci --prefix worker`. Use a separate Cloudflare account configuration,
   Worker name, domains and R2 bucket for a separate deployment. Match the
   `SYNC` binding to the Worker name and `FILES` to the bucket.
2. Configure a GitHub OAuth app with the site as homepage and
   `https://<your-domain>/api/auth/github/callback` as callback. Set
   `GITHUB_CLIENT_ID` and `ALLOWED_GITHUB_LOGIN` in `worker/cloudflare.config.ts`.
3. Provision the three required secrets in the deployment environment. Use
   independent random values for the two signing secrets. Keep local test
   values separate. Keep secrets out of the repository and command history.
4. For the repository deployment, check the Cloudflare account in
   `.github/workflows/deploy.yml` and its `CLOUDFLARE_API_TOKEN` repository
   secret. The workflow installs dependencies, builds the site, stamps
   `out/version.json` and runs `npx cf deploy` from the Worker directory.
5. Verify the deployed commit, health route and sign-in. For a separate installation
   also update the native host settings and the server URL used by the bridge.

## Running it locally

After building, `npm run dev --prefix worker` starts the local Worker with
the test secrets from the ignored `.dev.vars` file in the Worker directory.
For live sync use `npm run serve:devices`. The harness preserves socket upgrades
and uses local storage. See [Testing and operations](#md-testing-and-operations)
for the exact setup and checks.
