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

## Course automation

The local server and script entry point is `bridge/course-mcp.ts`. Use
`--tools` for the complete schema list. `bridge/course-tools.ts` defines the
same operations and permission levels for the Worker, desktop and agent.
`bridge/course-client.ts` keeps imports local and checks a scanned file's
fingerprint before reading the original. `bridge/course-update.ts` runs
unattended updates and follows jobs through collection. See
[Courses and the pipeline](#md-courses-and-the-pipeline) for setup and examples.

When a typed course request is waiting for a scan or pipeline, the bridge keeps
polling with `courseOnly`. It can run the job the lead just requested while
other chat turns and questions stay queued. This preserves the one-chat limit.

## Study tools in typed chat

![With Keep Codex ready enabled, plain text without context or extra tools can reuse a per-login server. Attachments and verification use regular jobs.](figures/typed-routing.svg)

**Settings → AI models → AI on your Mac** on the web shows the last reported catalog,
integrations, available quotas and average time to first text for models sampled
since restart. Logins can expire between reports. These options default off,
sync with **Other models consulted** and apply when the Mac claims the next typed chat,
including iPad requests.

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
- **Keep Codex ready** reuses a read-only app server per login for typed Codex
  chat. `warmEligible` permits `README.md` alone but excludes other files,
  uploads, images, notebook context, dialogue, follow-ups, code, web and library
  search. Research, study and verification bypass reuse. A changed conversation
  key or expired session restores history from the job.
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
routing, checks and study packs need **Other models consulted** switched on with an allowed model.
They can use work logins only when explicitly allowed for sub-agent use.

## The job loop

`padsync-bridge.ts` keeps a socket open to `/bridge`. A `{t: "course"}` hint asks
the production bridge to open the installed Mac app in the background for an
iPhone request. The hint carries no path or arguments. `bridge/course-wake.ts`
uses the same fixed launch as a scheduled scan. Course work must be enabled.

On `{t: "jobs"}`, and periodically as a backstop, the bridge calls `POST /api/bridge/claim` with:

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

**A dropped network.** `bridge/http.ts` keeps every request on HTTP/1.1. Node 26 would otherwise put
them all on one HTTP/2 connection and keep using it after it broke, so each request failed until the
bridge restarted. The bridge retries an interrupted input one part at a time. A course run waits
for contact before starting another model call. It retries pictures and the final result for
about four minutes. An incomplete reply leaves delivery unconfirmed.

If the bridge stops, leave the course job open. After ten minutes without an update, the Worker
can give it a new [[lease]]. The same Mac can resume from its saved calls. If it already saved
the finished result, it sends that result again without reading the sources or running the
models again. A different Mac has no access to those local checkpoints.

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

The browser gathers selected files in `src/lib/ask-bundle.ts` and assembles
the [[bundle]] with `buildBundle` in `src/lib/context.ts`. Native apps build
their own inputs. Optional search tools can add context.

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

**Why avoid PDF here?** Image PDFs force the model to read maths from pixels.
Text PDFs need embedded fonts and maths glyphs, still lose information on
extraction and cannot supply applicable notebook edits. Markdown and JSON
preserve print, notes and solutions. JSON ids allow page-level validation
and edits. PNG captures handwriting without sending bulky raw stroke points.

`buildBundle` is pure, independent of the UI and database. Preview and Send
share a cached bundle keyed by options and full page and ink stamps. A change
rebuilds it and refreshes Preview.

### Choosing what to send

The context chip selects a scope. Depending on the client, you can send the visible
screen, a page, selected pages, a lasso selection, the notebook or no notebook
context. On the Mac it starts with the iPad's screen. A screen crop can span pages. Book prompts stop at the farther of the
focused page and saved reading progress. Preview attachments before sending.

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
3. starts the agent there. The prompt lists file paths. Inline text and image
   limits can leave some material for the agent to open with its file tools.
4. removes the directory on exit. Startup sweeps abandoned job directories
   older than an hour (`STALE_JOB_DIR_MS`).

How each agent is restricted:

- **Claude Code** starts with `Read` on a standard file job and uses
  `--strict-mcp-config`. Editing adds `Glob`, `Grep`, `Write` and `Edit`
  (`--permission-mode acceptEdits`). Web search adds `WebSearch` and `WebFetch`.
  Running code requires edits and adds sandboxed `Bash`. A configured harness
  can also expose padSync's [[MCP|mcp]] tools.
- **Codex** uses `--sandbox read-only` or `workspace-write` for editable file
  jobs. Direct replies stay read-only. `--ignore-user-config` skips personal
  configuration.
- **Antigravity** runs in print mode with sandbox or accept-edits flags based on the job.
- **All agents** start with padSync's own environment variables removed (`agentEnv`), so the token
  isn't visible to them.

### Sending changes back

![Update page A by id, leave omitted B intact and propose a new page with blocks and no id. An unknown id is skipped.](figures/review-patch.svg)

Treat agent output as untrusted. Require `out/` and its subdirectories to be
real directories inside the job folder. Open files without following links,
verify each against its listing and enforce 20 files and 2 MB total. The
final update stores them as `resultFiles`. The course pipeline builds its own
`result.json`. For that one file the Worker allows 3.2 MB after checking the job type.

`src/lib/roundtrip.ts` patches supplied editable fields on known section ids.
A new page needs blocks and no id. Unknown ids and duplicate updates are skipped.
Omitting a page leaves it intact. Review proposals in
`src/components/ReviewView.tsx` or `mac/PadSyncMac/Chat/MacReviewSheet.swift`.
Only accepted edits reach the store.

For lecture PDFs, freeze each page's source PDF and page numbers at job creation
so later attachment changes cannot relabel it. Acceptance writes content, event
and receipt atomically. Predictable page ids prevent duplicate imports even
when two offline devices accept the same result.

## Jobs that return a file

For practice, diagnostics, exams and marking, `src/lib/ask-job.ts` sends the
question and files. Client code checks `out/<name>.json` and applies proposals
subject to any required review.

These jobs and flashcard drafts use the orchestrator from **Settings → AI models
→ Course pipeline**. They refresh that preference before submission, even if
you haven't opened Sources. With **Automatic**, the orchestrator is GPT-6.3
Astra at high effort. Study records have their own setting and follow the chat
default when unset (`src/lib/task-models.ts`).

## Plan usage and the model catalog

- **Catalog** (`bridge/catalog.ts`): on start-up and every 5 minutes, the bridge lists what this Mac
  can run: Claude Code's logins and models (from Claude Code's local model cache), every Codex
  [[Codex home|codex-home]] with a login (`~/.codex`, `~/.codex_personal`, `~/.codex_work`…), and Antigravity
  profiles. It reads only labels, model information and the account's email and plan; tokens never
  leave their files. The bridge posts changes to `/api/bridge/catalog`. Chat and Sources read the
  same model list from `/api/chat/catalog`. The bridge reads logins from local files before it
  claims a job. Antigravity's `agy models` needs a network request that can take several seconds.
  It runs alongside the claim loop so a queued chat can start right away.
- **Reasoning effort** comes from each login's model data. Claude Code can store the list of
  available models and their details in separate files. The bridge matches them by model ID and
  reads the runtime levels or thinking options. Codex lists reasoning levels in its model cache.
  Antigravity lists model variants by effort. If the levels are missing, the bridge and the API
  use the provider choices in `bridge/model-efforts.ts`. An explicit empty list means the model
  chooses its own effort.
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
| Waiting for the Mac | Check `status`, the configured server, token, available provider login and whether an earlier turn or course job is active. The bridge's log says how long a job waited when it was over 2 seconds (`claimed … s after it was asked`). |
| Running without new answer text | Inspect the activity and last [[heartbeat]]. A leased job may be waiting on a tool, quota or transcription. |
| The log repeats "fetch failed" but the site opens in a browser | The connection to padSync isn't recovering. Restart the bridge. An unfinished course run carries on from its last finished step. |
| Pipeline paused | Inspect the run's model, limits and recovery controls before starting duplicate work. |
| Done but no notebook change | Check returned-file validation, the review queue and the client collector. A finished job and an applied edit are separate events. |

A [[lease]] identifies the current claim. Restarting the bridge interrupts active
commands. Inspect the job and log first, and keep credentials and private excerpts
out of shared reports.
