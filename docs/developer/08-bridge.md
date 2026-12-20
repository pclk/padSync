# The Mac bridge and AI jobs

Every AI answer in padSync is produced on your Mac. The Worker only queues [[job]]s; the
**[[bridge]]** (`bridge/`), a Node.js program running in the background on the Mac, claims them and
runs the AI command-line tools you're already signed in to: Claude Code (`claude`), Codex (`codex`)
and Antigravity (`agy`).

This design has several advantages. No AI API key is ever stored on a server. Answers use your
existing subscriptions rather than paid API credits. The AI can read files that only exist on your
Mac, such as course folders and lecture recordings. And the tools' own features (sessions, web
search, sandboxes) come for free. The cost is that answers need the Mac to be awake; jobs asked
while it sleeps wait in the queue until it wakes.

This chapter covers the bridge itself, how a question travels to the AI and back, and how the AI is
kept from doing anything it shouldn't. The chat built on top, sub-agents and voice are in
[Chat, sub-agents and voice](#md-chat-sub-agents-and-voice); the course work is in
[Courses and the pipeline](#md-courses-and-the-pipeline).

## Installing and running the bridge

The bridge needs Node 22.18 or later. It uses Node's built-in TypeScript type stripping, so its
`.ts` files run directly with no build step; the catch is that they may only use TypeScript syntax
that can be erased (no enums, no namespaces).

With the Mac app ([The Mac app](#md-the-mac-app)), choose **Set Up Bridge…** in its menu-bar item or
the padSync menu: it makes the token, runs `setup` and `install`, and shows the bridge's status from
then on. By hand:

```bash
# 1. padSync → Settings → Mac bridge tokens → Create token, and copy it. Then, in this repository:
pbpaste | node bridge/padsync-bridge.ts setup --server https://p.siew.dev
node bridge/padsync-bridge.ts install     # a launchd agent: runs in the background, starts at login
node bridge/padsync-bridge.ts status      # agents found, token, calendar, Canvas, Panopto, uv, yt-dlp (--json: for the Mac app)
node bridge/padsync-bridge.ts run         # or run in the foreground, for debugging
node bridge/padsync-bridge.ts uninstall
```

- The token is read from [[stdin]], never from the command line, where other programs could see it
  in the process list.
- Settings live in `~/.config/padsync/bridge.json`, readable only by you (mode 600). Environment
  variables override the file.
- Logs go to `~/Library/Logs/padsync-bridge.log`.
- The bridge requires `https` and refuses redirects, so a misconfigured server address can't send
  the token somewhere else.
- `install` writes a [[launchd]] agent and creates `~/Library/LaunchAgents` and `~/Library/Logs`
  first if needed.

Optional settings in `bridge.json` include `sources` (where course folders live, or `false` to turn
course work off), `courseJobs` (how many courses may run side by side, 1 to 8, default 3),
`lectern` (the lecture server), `calendar` (Google Calendar), `subagents` (limits for sub-agents),
`codexHomes` (extra Codex logins) and `liveVoice` (spoken turns on warm workers: `false` turns them
off; they use the chat's own model unless `claudeModel`, `codexModel` or `effort` override it; see
[Live voice](09-chat-and-voice.md)).

## Study tools in typed chat

Open **Settings → Models → Mac bridge** in the web app. The panel shows the last catalog the
Mac reported, configured integrations, quota readings when available and average time to first
text across models with samples since the last restart. It is a configuration snapshot. A login
can expire between readings. The settings below start off and sync with **Sub-agents**.
The Mac applies them when it claims the next typed chat, including chats from the iPad.

- **Search across courses** lets the lead call `search_library`. It searches local text notes,
  subtitles, cached PDF pages and lecture units, plus visible Markdown and typed notes in
  synced notebooks. A search sends the phrase and up to 12 matching source fingerprints to
  the Worker under the running job's lease. It returns short excerpts and source names.
  The model sees the excerpts. Scanned handwriting needs prior text extraction. Cached
  pages may outlive a removed file. A short fingerprint identifies an unnamed cached page.
- **Sandboxed Python** adds `study_python` when **Run code** is on. On macOS, uv installs
  the math packages on first use. Each call gets a temporary directory, a CPU limit and
  a 45-second wall clock limit. The Python process applies Seatbelt before reading the
  model's code. It can print results and return a small `plot.png`. Network connections,
  subprocesses and writes outside the scratch directory are denied. This applies to this
  tool only. The provider's own code tools still follow the chat's Run code setting.
- **Keep Codex ready** reuses an app server per login for plain text with Web search, Run
  code and library search off. It restores history after idle expiry or a conversation
  change. Attachments, verification and study tasks use the regular job path.
- **Choose a model automatically** overrides the selected lead for typed questions. It scores
  allowed models by question length and keywords, model family, measured latency and
  remaining quota. It skips hidden models and readings below 5%. Without an eligible
  alternative the original selection stands. The answer identifies the chosen login and model.
- **Check difficult answers** holds the draft while a different allowed model checks it.
  The review appears separately with the answer. If no reviewer can run, the answer says so.
  Review uses the same task and quota limits as other sub-agents.

Try `/research compare two explanations of the central limit theorem` with Web search enabled
on Claude or Codex. The bridge requests primary sources with inline links and flags a response
without URLs. It does not independently validate those links. For a background task, attach
material and send `/study prepare me for the midterm`. The study agent gets the conversation
and up to 20 attached files. It writes directly for the student, and the Worker publishes the
finished pack in the same chat without a second model call. Other background answers return
to the lead with available original inputs from the triggering turn. Short source tokens
in a study pack or library answer open the notebook page when the bridge has its IDs.
For plain files the viewer shows the saved excerpt, including older quotes missing page IDs. Keep the Mac awake. Library search, Python, automatic
routing, checks and study packs require Sub-agents to be enabled with an allowed model.
They can use work logins only when explicitly allowed for sub-agent use.

## The job loop

`padsync-bridge.ts` holds one socket open to `/bridge`, which only ever hears `{t: "jobs"}`. When it
hears it (or every so often as a backstop), it calls `POST /api/bridge/claim` with:

- the agents it can run (Claude, Codex, Antigravity, as found on this Mac);
- the features it supports: `chat`, `voice` (if speech is set up), `sources` and `pipeline` (unless
  course work is turned off);
- the courses already busy on this Mac.

Older bridges that don't advertise a feature never receive jobs that need it, so a new job type
can't reach a bridge that doesn't understand it.

**Course jobs run beside chats.** A pipeline run can take an hour, so it mustn't block a
conversation. The bridge runs course jobs separately from chat jobs, up to `courseJobs` courses at
once, while one course's jobs always run one after another (they share the course's folder).

While a job runs, the bridge sends a [[heartbeat]] every few seconds, passes on cancellation from
padSync, and stops if its token is revoked.

## An "Ask", end to end

```
Mac or iPad: buildBundle (src/lib/context.ts) ─▶ POST /api/chat/threads/:id/turns (+ input parts)
                                                        │ job queued; the room sends {t:"jobs"} on /bridge
                                                        ▼
bridge: claim ─▶ a fresh private job folder with the bundle and an empty out/ ─▶ run the agent there
                    │ the answer streams: output, thinking, sub-agent cards ─▶ POST /api/bridge/jobs/:id
                    ▼ the agent exits
              collect out/ (safe files only) ─▶ final update with resultFiles and the session id
                    ▼
devices: the chat shows the reply; a returned notebook.json → "Review changes" → apply ticked pages
```

### What the AI sees: the bundle

The AI doesn't get access to padSync. It gets a small folder of files, the **[[bundle]]**, built in
the browser by `buildBundle` (`src/lib/context.ts`, with the browser-side gathering in
`src/lib/ask-bundle.ts`):

```
README.md          what each file is, and how to send changes back
notebook.md        the chosen pages as Markdown with LaTeX: headings, printed content, typed notes,
                   hidden solutions (marked as hidden), links to the pictures
notebook.json      the same pages in padSync's own format, each with its id
renders/01-q1.png  a picture of each page: printed content plus your handwriting
assets/…           pictures embedded in pages, named by their content
selection.md/.png  only when asking about a selection (highlighted text or lassoed ink)
study.md           for a course concept page: what you understand and what's open (see Studying)
reading.md         for a book: where you are, and not to give away what's ahead
```

**Why Markdown, JSON and PNG rather than a PDF?** A PDF the browser can make cheaply is just
pictures of the pages: the AI would have to read the maths back from pixels. A PDF with real text
needs fonts and maths glyphs embedded, and extracting text from it is still lossy. Most importantly,
the AI is allowed to *change* the material and send it back, and nobody can apply a PDF edit to a
notebook. Markdown and JSON keep printed content, typed notes and solutions exactly, and JSON in
padSync's own format can be checked and applied page by page. The PNG is the only faithful way to
carry handwriting, since ink has no text form and raw stroke points would be large and meaningless
to a model.

`buildBundle` is a pure function with no access to the screen or the database, so the preview and
the actual send use **the same bundle**: once built, it is cached against a signature of the options
and the full stamps of every page and its ink, and Send posts exactly that. If anything changes, it
is rebuilt and the preview refreshes.

### Choosing what to send

The context picker in the chat (`ContextControls.tsx`, `chat/ContextPicker.tsx`) controls the
bundle:

| Control | Default | Effect |
| --- | --- | --- |
| Scope: *None*, *This section*, *Sections…*, *Selection*, *Whole notebook* | This section | Which pages are included. A selection sends only its page plus the selection files. |
| Recent only | off | Only pages with activity in the last 24 hours. |
| Handwriting renders | on | One picture per page. Off sends text only. |
| Typed notes | on | Text boxes. Off also hides them in the pictures. |
| Hidden solutions | on | Sent, with an instruction not to reveal them. |
| Embedded images | on | Off replaces them with `[image: alt]` and leaves them out of the pictures. |
| Let AI edit a copy | on | The agent may write changed copies to `out/`. |
| Allow running code | off | Claude also gets a shell, inside Claude Code's [[sandbox]]. |

A summary line ("4 sections · 3 renders · ~12k tokens · 820 KB") is always visible, and **Preview**
lists exactly the files that will be sent. Token counts are estimates: about 4 characters per token
for text, and width × height ÷ 750 per picture, capped at 1,600 per picture. Limits: at most 64 files
and about 3.2 MB sent inline; if pictures push past that, the later ones are dropped and the preview
says so. Larger inputs, such as lecture PDFs, are uploaded in parts instead.

### Running the agent in a private folder

For each job the bridge (`withJobDir` in `bridge/lib.ts`):

1. creates a fresh temporary folder readable only by you (`0700`);
2. writes the bundle's files into it, checking that every path stays inside the folder and never
   following or overwriting existing files (`wx`), and creates an empty `out/` folder;
3. starts the agent with that folder as its working directory. The prompt names each file by its
   full path and, to save the agent a round trip per file, also includes the Markdown files and
   pictures directly;
4. deletes the folder afterwards, whatever happened: success, error, timeout, cancellation, shutdown
   or a failed upload. Leftovers from a crash are swept at the next start.

How each agent is restricted:

- **Claude Code**: by default only the `Read` tool and no [[mcp]] servers
  (`--tools Read --strict-mcp-config`). With *Let AI edit a copy*, also `Glob`, `Grep`, `Write` and
  `Edit`, with edits auto-approved only inside the job folder (`--permission-mode acceptEdits`).
  *Allow running code* adds `Bash` with Claude Code's sandbox switched on.
- **Codex**: `--sandbox read-only`, or `--sandbox workspace-write` when editing, and it ignores your
  personal Codex configuration (`--ignore-user-config`).
- **Antigravity**: run in print mode with permissions granted for that run only.
- **All agents** start with padSync's own environment variables removed (`agentEnv`), so the token
  isn't visible to them.

### Sending changes back

When the agent finishes, the bridge collects `out/`, carefully, because the agent controls what's
in it: `out/` and any folder inside it must be real folders inside the job folder (not links
elsewhere); files are opened without following links and must be the same file that was listed; at
most 20 files and 2 MB. They are sent with the final update and stored on the job as `resultFiles`.

In padSync, returned files are listed under the reply (`ReturnedFiles.tsx`). A returned
`out/notebook.json` gets a **Review changes** view (`src/lib/roundtrip.ts`): a summary of what changed
on each page (title, content, solution), with a checkbox per page. Only ticked changes are applied
(`applyNotebookChanges`); new pages are added at the end, unknown ids are ignored, and nothing is
deleted. Pictures the agent refers to are resolved to inline images before applying.

When a notebook is generated from attached lecture PDFs, each page keeps a reference to the exact
PDF and page numbers it came from, frozen when the job is created, so editing attachments later
can't relabel an existing result. Accepting a result writes the content, an event and a receipt in
one transaction, and the imported pages have predictable ids, so accepting the same result twice,
even offline on two devices, doesn't duplicate anything.

## Jobs that return a file

Many features outside the chat ask the AI for structured data rather than prose: study-record
updates, flashcard drafts, practice problems, diagnostics, exam papers, marking. They use a shared
helper (`src/lib/ask-job.ts`): send a question with files, and expect the answer in
`out/<name>.json`, which padSync then checks and applies in code. The AI never writes to padSync
directly; it proposes, and code (or you) decides.

Which model runs each of these is chosen per job type in Settings → AI models
(`src/lib/task-models.ts`), defaulting to the chat's default model.

## Plan usage and the model catalog

- **Catalog** (`bridge/catalog.ts`): on start-up and every 5 minutes, the bridge lists what this Mac
  can run: Claude Code's logins and models (from Claude Code's local model cache), every Codex
  [[codex-home]] with a login (`~/.codex`, `~/.codex_personal`, `~/.codex_work`…), and Antigravity
  profiles. It reads only labels, model information and the account's email and plan; tokens never
  leave their files. The catalog is posted to `/api/bridge/catalog` when it changes, and the chat's
  model picker shows it.
- **Usage** (`bridge/usage.ts`): how much of each Claude and Codex login's 5-hour and weekly
  allowance is used, with reset times. Codex reports it through `codex app-server` without running a
  model; Claude reports it on every run, and the bridge makes a tiny probe run when it hasn't heard
  for a while. Shown in Settings and the model picker, and used to steer sub-agents away from logins
  that are nearly out.

## Known limits of the sandboxing

This is restriction of the agents' tools, not isolation of the file system. A review of the bridge
(checked against the installed Claude Code and Codex help text, without paid runs) concluded:

- An agent allowed to read can read anything your user account can, including the bridge's own
  config file. `--tools Read` limits which tools Claude has; it doesn't confine where they read.
- Codex's `read-only` sandbox applies to the shell commands the model runs, not to MCP servers or
  other integrations.
- Two bridge processes sharing one token can't be told apart by the server beyond the claim
  [[lease]].
- A cookie-authenticated request from another site is refused; a request that slips through
  `SameSite` from a hostile page on the same site would not be.

Fixed since the review: agents no longer inherit `PADSYNC_*` variables; session endpoints refuse
cross-site changes; revoking a token stops a running bridge; `install` creates its folders first;
the bridge caps answers before sending them. Still open, highest priority first: real file-system
isolation for agents (and Claude's `--safe-mode`, Codex's `--ignore-rules`); redacting token-shaped
strings from every log; bounding the memory used while parsing an agent's output; not restarting
the launchd agent over and over after a token is revoked (it currently retries every 30 seconds).
