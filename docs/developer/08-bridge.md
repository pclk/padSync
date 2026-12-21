# The Mac bridge and AI jobs

The [[bridge]] is a Node.js process on the Mac. It claims a [[job]] from the
Worker, runs Claude Code (`claude`), Codex (`codex`) or Antigravity (`agy`), then
reports progress and results. The Mac needs to be awake, online and signed in
to an eligible tool. Local speech and file processing can run on the Mac, while
AI commands may send supplied material to their providers.

Use [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice) for the turn
lifecycle and [Courses and the pipeline](#md-courses-and-the-pipeline) for course jobs.

## Installing and running the bridge

Use Node 22.18 or later for the bridge. Node strips types and runs `.ts` files
directly. Avoid syntax that requires compilation, including enums and namespaces.

In the Mac app, choose **padSync → Set Up AI on This Mac…**. The app creates a
bridge token, runs setup and installs the background agent. For manual setup,
create a token in the web settings, copy it once and run these from the repository
root on the Mac that will run the jobs.

```bash
pbpaste | node bridge/padsync-bridge.ts setup --server https://p.siew.dev
node bridge/padsync-bridge.ts install
node bridge/padsync-bridge.ts status
```

Use `status --json` for the readings behind the menu. For foreground debugging,
stop the installed agent with `node bridge/padsync-bridge.ts uninstall` after active
jobs finish, then run `node bridge/padsync-bridge.ts run`. Stop the foreground
process and run `install` again to restore startup at login.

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
the live voice section of [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice)).

## Study tools in typed chat

![With Keep Codex ready enabled, plain text without context or extra tools can reuse a per-login server. Attachments and verification use regular jobs.](figures/typed-routing.svg)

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
Browser or native app → selected files and question
  → POST /api/chat/threads/:id/turns (chat) or POST /api/jobs (structured ask)
  → room queues after any declared uploads finish
  → bridge claims → prepares inputs → runs the chosen tool
  → bridge reports progress and returns files with the final update
  → client displays the answer or validates and applies a structured result
```

### What the AI sees: the bundle

![The same selection can provide Markdown for reading, JSON for identifying edits and PNG images for inspecting the handwriting.](figures/ask-bundle.svg)

The default input is a [[bundle]] of selected files. The browser uses
`src/lib/ask-bundle.ts` to gather data and `buildBundle` in `src/lib/context.ts`
to assemble it. The native apps assemble their own inputs. Optional search
tools can add further material. A notebook bundle can contain the following files.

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

The context chip selects a scope. Depending on the client, you can send the visible
screen, a page, selected pages, a lasso selection, the notebook or no notebook
context. A screen crop can span pages. Reading mode limits context to the furthest
page reached. Preview attachments before sending.

The browser's `DEFAULT_CONTEXT` enables renders, notes, solutions, images and
edits to a copy. The calling screen supplies the scope. **Hidden solutions** can
therefore travel to the model even while the answer stays folded in the UI.
Recent only filters by activity in the past 24 hours. Running code starts off
and the bridge checks permissions separately from the file selection.

A summary line ("4 sections · 3 renders · ~12k tokens · 820 KB") is always visible, and **Preview**
lists exactly the files that will be sent. Token counts are estimates: about 4 characters per token
for text, and width × height ÷ 750 per picture, capped at 1,600 per picture. Limits: at most 64 files
and about 3.2 MB sent inline; if pictures push past that, the later ones are dropped and the preview
says so. Larger inputs, such as lecture PDFs, are uploaded in parts instead.

### Running the agent in a private folder

For a standard command-line run the bridge (`withJobDir` in `bridge/lib.ts`):

1. creates a fresh temporary folder readable only by you (`0700`);
2. writes the bundle's files into it, checking that every path stays inside the folder and never
   following or overwriting existing files (`wx`), and creates an empty `out/` folder;
3. starts the agent with that folder as its working directory. The prompt names each file by its
   full path and, to save the agent a round trip per file, also includes the Markdown files and
   pictures directly;
4. deletes the folder afterwards, whatever happened: success, error, timeout, cancellation, shutdown
   or a failed upload. Leftovers from a crash are swept at the next start.

How each agent is restricted:

- **Claude Code**: by default only the `Read` tool and no [[MCP|mcp]] servers
  (`--tools Read --strict-mcp-config`). With *Let AI edit a copy*, also `Glob`, `Grep`, `Write` and
  `Edit`, with edit approval configured for the run (`--permission-mode acceptEdits`).
  *Allow running code* adds `Bash` with Claude Code's sandbox switched on.
- **Codex**: `--sandbox read-only`, or `--sandbox workspace-write` when editing, and it ignores your
  personal Codex configuration (`--ignore-user-config`).
- **Antigravity** runs in print mode with sandbox or accept-edits flags based on the job.
- **All agents** start with padSync's own environment variables removed (`agentEnv`), so the token
  isn't visible to them.

### Sending changes back

![A returned edit to A becomes a patch, omitted page B stays intact and new page C with blocks is proposed for addition.](figures/review-patch.svg)

When the agent finishes, the bridge collects `out/`, carefully, because the agent controls what's
in it: `out/` and any folder inside it must be real folders inside the job folder (not links
elsewhere); files are opened without following links and must be the same file that was listed; at
most 20 files and 2 MB. They are sent with the final update and stored on the job as `resultFiles`.

For a returned `notebook.json`, `src/lib/roundtrip.ts` compares the proposed
pages with the notebook. The web review is `src/components/ReviewView.tsx`.
Native Mac review is `mac/PadSyncMac/Chat/MacReviewSheet.swift`. Accept or
reject the changes there. The client writes accepted edits into the store.
A missing page in the returned file never requests deletion.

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
  [[Codex home|codex-home]] with a login (`~/.codex`, `~/.codex_personal`, `~/.codex_work`…), and Antigravity
  profiles. It reads only labels, model information and the account's email and plan; tokens never
  leave their files. The catalog is posted to `/api/bridge/catalog` when it changes, and the chat's
  model picker shows it.
- **Usage** (`bridge/usage.ts`): how much of each Claude and Codex login's 5-hour and weekly
  allowance is used, with reset times. Codex reports it through `codex app-server` without running a
  model; Claude reports it on every run, and the bridge makes a tiny probe run when it hasn't heard
  for a while. Shown in Settings and the model picker, and used to steer sub-agents away from logins
  that are nearly out.

## Known limits of the sandboxing

A private job directory organises inputs and outputs. It does **not** confine
every provider tool to those files. Read access depends on the process and
tool. A shell [[sandbox]] does not automatically cover an [[MCP|mcp]] server.
The bridge removes its own environment variables from agent processes. Its
configuration and logs still need protection as local files. Review attachments
and enabled tools before using sensitive material.

## When a job appears stuck

| Observation | First check |
| --- | --- |
| Uploading | Check which declared part is missing. A bridge cannot claim an incomplete upload. |
| Waiting for the Mac | Check `status`, the configured server, token, available provider login and whether an earlier turn or course job is active. |
| Running without new answer text | Inspect the activity and last [[heartbeat]]. A leased job may be waiting on a tool, quota or transcription. |
| Pipeline paused | Inspect the run's model, limits and recovery controls before starting duplicate work. |
| Done but no notebook change | Check returned-file validation, the review queue and the client collector. A finished job and an applied edit are separate events. |

A [[lease]] identifies the current claim. Restarting the bridge interrupts active
commands. Inspect the job and log first, and keep credentials and private excerpts
out of shared reports.
