# The Worker

The server is a single Cloudflare [[worker]] (`worker/`). It serves everything at `p.siew.dev`: the
web app's static files, the HTTP API, and each user's [[durable-object]], which holds all of that
user's data. Its configuration is `worker/cloudflare.config.ts`, and it is deployed with Cloudflare's
`cf` command-line tool.

The Worker is deliberately small. It never calls an AI model, never renders pages, and never
processes course files. It stores rows, relays messages between sockets, keeps a queue of jobs for
the Mac, and signs addresses for PDF uploads.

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

All of a user's data lives in one Durable Object, the **[[room]]** (class `SyncRoom`), addressed by
name: `env.SYNC.idFromName(login)`, with a location hint of `apac` so it is created near the user.
padSync admits a single GitHub account (`ALLOWED_GITHUB_LOGIN`), so in practice there is one room.

API routes don't touch the room's database directly. A route runs in the Worker, checks the caller,
then calls an operation inside the room over [[rpc]] (`ctx.room(area, op, args)`). The operation
runs inside the room, where requests are handled one at a time. A read followed by a write inside
one operation therefore needs no lock: nothing else can run in between.

## Inside the room

`SyncRoom` (in `index.ts`) is a thin wrapper around `RoomCore` (`room.ts`), which holds all the
logic. `RoomCore` receives everything it depends on as arguments: the SQL database, a way to run a
transaction, the clock, a way to send to sockets. In production those are Cloudflare's; in tests
they are Node's built-in SQLite (`node:sqlite`) and plain functions. That's why the whole API can be
tested in-process with [[vitest]] without Cloudflare.

### Sockets and hibernation

The room accepts two kinds of [[websocket]]:

- **Device sockets** (`/ws`): every open copy of the app. They carry sync exchanges, receive `rows`
  pushed after other devices' changes, and relay live [[frame]]s.
- **The bridge socket** (`/bridge`): the Mac bridge's. It only ever hears `{t: "jobs"}` ("a job was
  queued, come and claim it"). It can't sync or read notebooks.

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
area is one import and one list entry.

| Area | Its tables | Its routes |
| --- | --- | --- |
| `account` | `user_prefs`, `sync_config`, `sync_settings` | Sign-in (`/api/auth/github`, `/callback`, `/logout`), `/api/status`, preferences (`/api/prefs`), sync (`/api/sync`, `/api/sync/ticket`, `/api/sync/snapshot`, `/api/sync/live`), timing (`/api/sync-config`) |
| `tokens` | `device_tokens` | List, create and revoke bridge tokens (`/api/tokens`) |
| `files` | `notebook_pdfs`, `notebook_pdf_parts` | PDF upload and download (`/api/pdfs`, `/parts/:n`, `/file`, `/import`) |
| `jobs` | `jobs`, `job_inputs`, `chat_input_parts`, `job_subtasks` | Create, list, read and cancel jobs, upload inputs, record latency traces, stop a sub-agent |
| `chat` | `chat_threads`, `chat_files` | Threads, turns, regenerate, edit, fork, the model catalog, prices, usage |
| `bridge` | `lectern_hosts`, `account_usage` | Everything the Mac bridge calls: claim, update, inputs, sub-agent cards, follow-ups, model catalog, plan usage, lecture address, its socket ticket |
| `history` | (uses `entity_revisions`) | A page's history (`/api/notebooks/:id/history`) |
| `migrate` | — | The one-off `/admin/*` import paths used to move data off the old Postgres database |

The sync store itself (`entities`, `events`, `meta`, `entity_revisions`, `room_meta`) is in
`worker/src/core.ts`; see [Sync](#md-sync). `entity_revisions` keeps the version each write
replaces; several edits to one row within 5 seconds keep only the version from before them, so a
note typed key by key doesn't fill the history.

A few conventions keep the areas consistent: times are whole milliseconds in SQLite and ISO date
strings on the wire; JSON columns are stored as text and parsed on the way out; responses are
marked `Cache-Control: no-store`, so no proxy or browser ever caches user data.

## Who may call what

There are three kinds of caller, and the router never lets one stand in for another (`router.ts`,
`auth.ts`):

| Caller | How it proves who it is | What it may use |
| --- | --- | --- |
| **A browser or the iPad app** | The `padsync_session` [[session-cookie]] | Everything except `/api/bridge/*` |
| **The Mac bridge** | `Authorization: Bearer psd_…`, a [[device-token]] | Only `/api/bridge/*` |
| **Admin scripts** | `Authorization: Session …`, a server token | Only `/admin/*` |

### Signing in

Sign-in uses GitHub [[oauth]]:

1. `/api/auth/github` creates a random one-time *state*, stores it in a short-lived cookie bound to
   this browser, and sends you to GitHub.
2. GitHub sends you back to `/api/auth/github/callback` with a code and the state. The Worker checks
   the state matches the cookie (so nobody can complete someone else's sign-in), swaps the code for a
   GitHub token, reads your GitHub login, and refuses anyone but `ALLOWED_GITHUB_LOGIN`.
3. It sets `padsync_session`, valid for a year, signed with `SESSION_SECRET` using [[hmac]]. The
   cookie is `HttpOnly` (scripts can't read it), `SameSite=Lax` and `Secure`.

**The native app** can't read the browser's cookie, so it signs in its own way
(`worker/src/api/native-auth.ts`): `ASWebAuthenticationSession` opens `/api/auth/native/start` with a
[[pkce]] challenge; the usual GitHub callback hands the app a one-time code at `padsync://auth`
(never a GitHub code or a session); and `POST /api/auth/native/exchange` swaps the code and its
verifier for a **native session**: a random token, only its hash stored, 30 days, revocable. The
app keeps it in the Keychain (this device only) and sends it as `Authorization: Session-Token …`.
The Mac's Settings list these sessions and can sign one out, which closes its sockets at once.

**[[csrf]] protection**: any request that changes something (anything but GET) with a session
cookie is refused if its `Origin` header names another site. A token sent to a session endpoint is
refused with 403 even if a cookie is also present, so a leaked bridge token can never act as you in
the app.

### Short-lived tokens

The Worker also signs its own small tokens: base64 JSON plus an HMAC keyed by `SYNC_SECRET` (a
different secret from the session's, so none of them can be turned into a sign-in). Each lasts two
minutes:

- a **[[ticket]]**, fetched by a device with its cookie, to open its `/ws` socket (browsers can't
  set headers on a WebSocket, so the ticket travels as a WebSocket subprotocol);
- a **bridge ticket**, fetched by the bridge with its device token, to open `/bridge`;
- a **server token**, used by admin scripts calling `/admin/*` on your behalf.

### Device tokens

The bridge authenticates with a device token (`api/tokens.ts`), created in Settings → Mac bridge
tokens:

- 256 random bits, prefixed `psd_` so it is recognisable if it ever leaks into a log.
- The room stores only its [[sha256]] hash, and the plain token is shown once, when created.
- It is scoped to `/api/bridge/*`: it can claim and answer jobs, but not sync, read notebooks, list
  jobs, or create and revoke tokens.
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

```
uploading ─▶ queued ─▶ running ─▶ done
                 ▲         │            error
                 │         │            cancelled
                 └─────────┘ no heartbeat for 10 minutes: claimable again (with a new lease)
```

1. **Created.** `POST /api/jobs` (or a new chat turn) stores the question and its files. Small files
   travel inline; large ones (lecture PDFs, recordings) are declared up front and uploaded in parts
   with `PUT /api/jobs/:id/inputs` while the job is `uploading` (`src/lib/uploads.ts`).
2. **Queued.** The room wakes the bridge over its socket (`wakeBridge` sends `{t: "jobs"}`).
3. **Claimed.** `POST /api/bridge/claim` hands out the oldest suitable job. "Suitable" means: the
   bridge runs the agent the job names (Claude, Codex, Antigravity) and advertises the job's
   feature (`chat`, `voice`, `sources`, `pipeline`); a chat turn waits until earlier turns of its
   thread finish; a course job waits while another job of the same course is running on the Mac. The
   claim returns a [[lease]] id (`clm_…`) that every later call for this run must name.
4. **Running.** The bridge sends the answer as it streams (`output`, `thinking`, sub-agent cards)
   with `POST /api/bridge/jobs/:id`, and a [[heartbeat]] every few seconds.
5. **Finished.** The last update carries the status and any files the agent returned
   (`resultFiles`). Output is capped at 200,000 characters and thinking at 100,000.

If a bridge goes quiet for 10 minutes (`STALE_AFTER_MS`), the job can be claimed again, with a new
lease. The old run's calls name the old lease and are refused, so two bridges can never both write
the answer. (Network outages also stop heartbeats, so a reclaim doesn't prove the first run died.)

A job's inputs are deleted when it finishes. Chats are the exception: the latest turn of each live
thread keeps its inputs so *Edit and resend* can reuse them; older turns keep only their question,
options and results.

## Chats

A **thread** is a row in `chat_threads`; each **turn** is a `jobs` row with `kind = 'chat'`, a
`thread_id` and a `turn` number. A thread stores its agent and model options, the agent's saved
session (`agent_session`, so the next turn can resume it), whether it's pinned or archived, and a
soft-delete time. Deleting a thread cancels its running turns.

Reading a thread while a reply streams is designed to move as little data as possible. The client
asks for turns updated since a time, and for a running turn, only the text after the length it
already has. Lengths are counted in Unicode code points so that emoji and non-Latin text never split
mid-character. See [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice) for how the client
uses this.

## PDFs in R2

`api/files.ts` handles PDF storage in [[r2]]:

- **Keys** are a hash of the login plus a server-made random id, never the file's name.
- **Uploads** go straight from the browser to R2 using [[presigned-url]]s the Worker signs, in 8 MiB
  parts ([[multipart-upload]]). Completing an upload checks every part's number and size, the total
  size, and the file's first bytes (`%PDF-`). The browser supplies the [[sha256]] fingerprint and
  page count; the server checks the signature and size rather than parsing the whole file.
- **Downloads** use signed addresses valid for five minutes. Devices check size, signature and
  fingerprint before caching.
- **Clean-up** removes uploads still pending after a day, PDFs of deleted notebooks, and PDFs whose
  notebook never reached the server after 30 days. Cancelled or failed uploads are aborted and
  deleted straight away.

## Secrets and configuration

| Name | What it's for |
| --- | --- |
| `SYNC_SECRET` | Signs tickets, bridge tickets and server tokens. |
| `SESSION_SECRET` | Signs the session cookie and PDF addresses. Changing it signs every device out. |
| `GITHUB_CLIENT_SECRET` | GitHub sign-in. `GITHUB_CLIENT_ID`, `ALLOWED_GITHUB_LOGIN` and the domains are plain settings in `cloudflare.config.ts`. |
| `CANVAS_TOKEN`, `CANVAS_TOKEN_EXPIRES` | Optional: the Canvas status check in Settings. NUS caps Canvas tokens at 30 days. |

## Setting up a deployment from scratch

1. Install the Worker's tools and create the R2 bucket:
   `cd worker && npm ci && npx cf r2 buckets create padsync-files --location-hint apac`.
2. Create a GitHub OAuth app (GitHub → Settings → Developer settings → OAuth Apps): homepage
   `https://<your-domain>`, callback `https://<your-domain>/api/auth/github/callback`. Put its client
   id in `GITHUB_CLIENT_ID` in `worker/cloudflare.config.ts`, with your domains in `domains` and your
   GitHub login in `ALLOWED_GITHUB_LOGIN`.
3. Write the secrets to a JSON file kept outside the repository (a password manager is a good home):
   `SYNC_SECRET` and `SESSION_SECRET` random (for example `openssl rand -base64 32`), and the OAuth
   app's `GITHUB_CLIENT_SECRET`.
4. Build and deploy: `npm ci && npm run build`, then
   `cd worker && npm ci && npm run deploy -- --secrets-file <file>`.
5. Open the site, sign in with GitHub on Settings, and on the iPad add it to the Home Screen (or
   install the native app).

Without signing in, the app still runs and keeps everything on the device ("Local only").

After that, pushing to `main` deploys automatically (`.github/workflows/deploy.yml`) once CI passes.

## Running it locally

`cd worker && npm run dev` runs the whole app on your machine: the Worker, a local Durable Object and
a local R2, with secrets from `worker/.dev.vars`, serving the last `npm run build`. For the two-device
checks use `npm run serve:devices` instead. Plain `vite dev` drops WebSocket upgrades, so sync would
silently fall back to polling.
