# Courses and the pipeline

A **course** links a library folder to original files on the Mac. The approved
syllabus assigns stable topic ids. The pipeline normally writes a weekly
**Overview** before the lecture and a **Lesson** afterwards. Custom pages
and interactive activities are separate outputs.

## Follow one update

1. In **Sources**, add the Week 5 tutorial and answer sheet. The Mac scans
   imported files automatically. With course topics approved, click
   **Process** beside a file or select both for a single update.
2. For study pages, the writer can use the original page images. For handwritten
   grading keys, choose **Source-faithful** before processing. Generated practice
   answers cannot serve as official keys.
3. Wait for checks to finish. A preview can appear while writing is in progress.
4. The submitting client can publish new pages and sync them to the iPad.
   Review edits to existing pages before applying them. Reusing sections keeps
   ink attached to the same concepts.

| Operation | Code and result |
| --- | --- |
| Scan | A `sources` [[job]] runs `bridge/sources.ts`. The client reconciles paths and fingerprints with `source` entities. |
| Propose topics | A `pipeline` job with step `concepts` returns a proposal. Approving it updates the course folder. |
| Assign weeks | `assign` checks filenames against the schedule in `bridge/week-schedule.ts`. For unclear files, `bridge/week-assignment.ts` checks excerpts and can split PDFs across weeks. |
| Plan | `plan` returns a selection for approval. Autonomous processing can plan within `process`. See `bridge/source-orchestrator.ts`. |
| Process | `process` reads eligible material, reuses checked work and writes affected weeks in `bridge/pipeline.ts` and `bridge/compose.ts`. |
| Render | `pages` uses existing evidence for selected weeks. Use reprocessing when the original needs a new reading. |
| Publish | `src/lib/course-jobs.ts` tracks the run, `src/lib/course-refresh.ts` calculates impact and `src/lib/pipeline.ts` handles the notebook content. |

## Which settings change the result

The native app and browser profiles on the same Mac can save different settings.

| Choice | Initial value | Effect |
| --- | --- | --- |
| Scope | All weeks and all lecture groups | Limits files, page ranges, topics and weeks. Held files and uncertain matches have separate rules. |
| Workflow | Autonomous | Chooses whether planning runs automatically, needs approval or uses manual selections. |
| Processing preset | Moderate | Controls commentary, chunk size and textbook coverage. |
| Lesson writing | Balanced | Uses scoped originals and targeted checks. Learning-first encourages additional examples. Source-faithful adds dedicated transcription and full claim review. |
| Handwritten answers | Complete working with Balanced verification | Controls recovery of supplied working in Source-faithful mode. This is independent of Balanced reference writing. |
| Course model | Pipeline default, initially Automatic | Sets models for planning, reading, maths, writing and verification. A course can keep its own settings. |

See `src/lib/source-plan.ts`, `src/lib/course-processing.ts` and
`bridge/course-workflow.ts` for the defaults. To reproduce a run, record its scope,
settings, selected inputs and model choices together.

## Let an AI work on a course

On the Mac, open **Settings → Advanced → AI on this Mac**. In a browser, use
**Settings → AI on your Mac**. Set **Course access** on the token used by the
bridge. The grant covers all courses in the signed-in account. New and
existing tokens start with access off.

| Permission | What the agent can do |
| --- | --- |
| Off | Course tools are unavailable. Ordinary chat and existing manual jobs still work. |
| Read | Inspect courses, original pages, handwriting, study records, settings, forecasts, job results and previews. The selected AI can see this material. |
| Run | Also scan, propose topics, match weeks, process or reread files, generate pages, and control or cancel jobs. Processing can spend model usage and publish new pages. |
| Full | Also create courses, import originals, change settings, make study materials, approve proposals, apply or discard edits, and remove content. |

Use a typed request such as `/course Check CS1231S for missing Week 5 topics`.
For a course managed in a desktop browser use `/course @browser` and keep the
signed-in tab visible. The first eligible desktop of the chosen type claims
each call. Stick to one profile throughout a run. Course settings, job collection
and pending reviews belong to that desktop. The Mac bridge runs the actual jobs.
Turn the grant off to stop new calls. Jobs already accepted continue until they
finish or you cancel them.

### Connect an external agent

On the bridge Mac, install the repository packages with `npm ci`. In your
[[MCP|mcp]] client, add a local server with command `node` and the absolute
path to `bridge/course-mcp.ts` as its argument. Leave out the tool name to
serve requests over standard input and output. It reads the existing bridge
configuration. Keep the device token out of chat and command arguments.
Use `--read-only` to narrow the grant for this client or `--browser` to
choose the desktop browser. Restart the client after changing the grant to
refresh its tool list. The Worker checks the current permission on each call.

For scripts, run commands from the repository root. Replace the example IDs
with the ones returned by the preceding commands.

```bash
node bridge/course-mcp.ts --tools
node bridge/course-mcp.ts list_courses
node bridge/course-mcp.ts create_course '{"code":"CS1231S","name":"Discrete structures"}'
node bridge/course-mcp.ts --import-dir "$HOME/Slides" import_course_file '{"courseId":"COURSE_ID","attachment":"lecture.pdf","path":"Week 5/Lecture.pdf"}'
node bridge/course-mcp.ts scan_sources '{"courseId":"COURSE_ID"}'
node bridge/course-mcp.ts get_job_status '{"courseId":"COURSE_ID","jobId":"JOB_ID","waitSeconds":12}'
node bridge/course-mcp.ts estimate_cost '{"courseId":"COURSE_ID","week":5}'
```

`--tools` prints the input schemas offline. A connected client sees just the
tools its grant allows. Import can also use a chat attachment or inline text.
Use an import directory containing only files the agent may copy. Originals
stay in the Mac course folder. Import refuses existing paths, hidden names,
links and traversal. For large results, repeat the query with `offset` set
to `nextOffset` and join the returned fragments.

### Run an update unattended

```bash
node bridge/course-mcp.ts --update COURSE_ID
node bridge/course-mcp.ts --update COURSE_ID --approve-topics --approve-plan --apply-changes
```

The first command scans, proposes topics for a new course, and processes eligible
pending files using the desktop’s saved settings. It stops at any required
decision. The second command authorises all three kinds of review for this run.
Use only the flags you intend. Each flag needs Full access. Automatic application
can change annotated notebooks. Pre-existing reviews and unrelated jobs remain
untouched. The command writes job IDs to standard error and a JSON report to
standard output. Inspect `state` and `verification` for failures, skipped work,
missing sections, warnings and reviews. The command waits up to six hours.
If interrupted, inspect the last job ID and outstanding decisions before restarting.

### Direct individual steps

1. Use `list_courses` and `get_course`. The configuration, model list, topics,
   history, proposals and study insights have separate views.
2. Use `list_sources` after collection. Pass both the file ID and fingerprint
   when inspecting, changing or reprocessing a specific version. Read original
   text or PDF images with `inspect_source`. A processed recording has a cached transcript.
3. Use `propose_topics` and `approve_topics`, or enter an approved syllabus with
   `add_topics`. Use `assign_weeks` or `configure_source` to refine file choices.
   `configure_processing` sets models, budgets, workflow, scope and the daily schedule.
4. Run `process_files`, `reprocess_week` or `write_course_page`. In Assisted mode
   inspect the proposal and pass the plan's job ID to `review_reading_plan`.
   Follow each job until collection finishes. `get_job_status` can show activity,
   individual calls, live drafts, usage and results. Use `control_job` for
   pause, resume, routing, retry, priority and limits.
5. Inspect `preview_changes` before sending its signature to `apply_changes`.
   A stale signature requires another preview. Use `read_course_page` and
   `verify_results` to check publication and any remaining gaps. The report
   checks structure and recorded outcomes. Review factual accuracy against originals.

## Making a course

![The course code connects a synced library folder to a directory on the Mac. The course folder stores topics and weeks while the Mac holds originals.](figures/course-roots.svg)

**Mac.** Choose **New course…** from the + beside **Collections**, then open
the course's Sources. Use **Import**, or drop files on the list, to copy originals to the default
folder. Replace existing files in Finder. Choose **Scan folder**, check the course model, then propose and approve syllabus topics.
Tick pending files, choose the pages to update and select **Process** or **Plan**. The board
lists weekly notebooks and files needing attention. Repeat the scan and update
for new lectures.

**Browser.** In a library folder, choose **Make it a course**.
The course code names its Mac directory.

```
~/padSync/Courses/CS1231S/          ("sources": { "root": "…" } in bridge.json moves it)
  Admin/Syllabus.pdf
  Week 5/L09 notes.pdf
  Recordings/L09.mp4
  Tutorials/T5.pdf
```

The synced folder entity holds the [[concept tree|concept-tree]], weeks,
assessments and statistics. All nested notebooks belong to the course.

## Course jobs run on their own

![The bridge writes a draft from selected originals. Once checks pass, the submitting client can publish a notebook from the workspace. The iPad receives the pages through sync.](figures/publication.svg)

- **Bridge.** Runs commands and keeps local evidence and checkpoints.
  Chats and different courses can run concurrently. Jobs sharing one course
  folder run serially.
- **Worker.** Stores the job, step log and [[workspace]].
- **Submitting client.** Tracks and publishes results. Closing Sources leaves
  the collector running. Closing the client can delay publication. Other
  clients can preview without owning the job.

**An open app can be behind.** After a deploy, an open page stays on the old build until it reloads,
and a run's pages are made for the app that asked. So starting a run checks for a newer build first.
The browser asks you to press Reload (`src/lib/newer-build.ts`). The Mac app moves its hidden page to
the new build by itself, then sends the run. If a request still comes from an app too old to put
pictures back, the bridge refuses it before any model call.

The web collector stores jobs in [[localStorage|localstorage]], coordinates
same-profile tabs with [[Web Locks|web-locks]] where supported and records
receipts to prevent duplicate application.

### Start from the iPhone

In **Jobs → +**, choose **Scan folder** to discover files. Wait for the
desktop to apply the scan. Then use **Process pending files** to read eligible
new, changed and failed files. The desktop applies its current week scope,
page selections, holds, processing preset and model preferences. Approve the
topics first. Pending proposals, reading plans or changes to existing pages
can block processing. Assisted mode produces a plan to approve in Sources.

For a single run, **Process selected files → Choose files** works like the
desktop’s direct file action. Choose up to 1,000 synced files, including
previously processed ones. The phone leaves textbooks and supplementary
files out of both lists. The desktop checks their use again when it prepares
a selection, since you can change a file’s use without changing its contents.
The choice can override a scheduled week filter.
The desktop still checks holds, page ranges, duplicate handling and the
lecture group. It stops the request if any selected version is missing,
changed or blocked. Existing course evidence can still inform page writing.
The saved schedule and source choices stay unchanged.

The phone defaults to **Mac app**. Choose **Desktop browser** for a course
managed in a browser profile. Reload an older tab to pick up support for
selected files. Keep the intended profile open because the
first eligible desktop of that type to prepare the request owns the result.
`src/lib/course-jobs.ts` waits for sync, saves the information it needs for
review, then supplies inputs for the same job id. If the reply gets lost,
the desktop checks the owner before collecting a result. Closing the phone
doesn’t interrupt processing.

Open the run in **Jobs** to see progress or change the next steps. A pause
allows current calls to finish. Changing the model from the phone replaces
the model for future calls, including image reading, and clears the run’s
fallback list. Restore the original models to undo that override. The
desktop still handles saved preferences and final review of existing pages.

## Sources: what files the course has

On the Mac, use **Import** or drop files in **Sources** or **AI activity** while
a pipeline runs. New files appear in **Sources** for the next run. The current
run keeps its original selection. If you already copied files into the course
folder, choose **Find new files** in **Sources**. This reads only new local
paths. After the run, use **Scan folder** to pick up replacements, moves,
removals and downloads.

**Scan folder** submits a `sources` job. After downloading linked Canvas
files and Panopto recordings, the bridge scans up to 1,000 files per course,
skipping hidden files and links. It returns path, size, modification time,
[[SHA-256|sha256]] fingerprint and class. Automatic week assignment runs separately.

The submitting device compares this metadata with `source` rows. A missing
course directory leaves them unchanged. A partial scan can infer disappearance
or a move only where it had coverage. Unreadable paths and truncation at the
file limit are not evidence of deletion.

| Found in the scan | Becomes |
| --- | --- |
| A path not seen before | a new source, **New** |
| The same path, the same fingerprint | unchanged |
| The same path, new content | **Changed** if it had been processed, else still **New** |
| A missing file's fingerprint at a new path | the same source, moved (it keeps its history) |
| A known path that's missing | **Gone**, kept until you remove it |
| Processed content back after being gone | **Processed** only for a matching completed fingerprint with no partial reads |

**Classes** come from the file's extension and folder names: *video* (`.mp4`, `.mov`, `.m4a`…),
*admin* (syllabus, schedule, rubric…), *problem* (tutorial, lab, assignment, past year, exam, quiz…),
*interactive* (`.ipynb`, `.py`, `.m`, `.sh`, `.bash`, `.java`…) and *readable* (everything else). Admin files are read
for dates and the concept tree; problem files for problems and solutions.

### The Sources page

On the Mac, **Sources** lists the files under their teaching weeks. Tick a week or single files.
**Next run** says how many are ticked and which weeks they cover. New and changed files in the
course's scope are ticked already. A file that has been read can be ticked to read it again. **Clear**
unticks everything, and **Select 2 waiting files** brings the waiting ones back. The button says what will
happen: **Process**, **Reprocess**, or in Assisted mode **Plan**, which asks for a reading plan first.
Set PDF page ranges in **Settings**.

In a browser, open **Study pages** to see the checklist. Expand a group to check
names and page ranges. Previously processed files appear under **Read again**.

Choose **Overview** independently. **Lesson** selects or clears both of its
children. **Notebooks** updates the written pages. **Activities** lets the AI
choose how much coding or interactive practice a week needs. It can propose
activities for several sections, just one, or none. Related tasks in the same
section share a multi-step exercise. Clearing **Activities** keeps the exercises
on sections that remain in the notebook.

To update practice on an existing Lesson, leave only **Activities** checked.
Choose a saved Lesson if several weeks are in scope, then click **Update
Activities**. On the Mac, **Update Activities…** in a week's **⋯** does this with no files
ticked. It works in Saver and Assisted mode too. Review the proposed activities together before applying them. The Overview, notebook text,
annotations, cards and file reading status stay as they were. If you have no
published Lesson for that week, select **Notebooks** to make one first.

An assisted plan and any follow-up writing keep the run’s choices. They reset for
the next run. Scheduled updates still use the course settings.

On Mac, choose **Inspect with study page** from a file’s **…** menu to compare it
with a page. **Select all files** beside the course title ticks every file shown, including
processed files, which are read again. Held files, other lecture groups and
duplicates stay out. Open the preset to set reading depth or compare estimates.
The token range shows estimated input and output for the ticked files. The saved
schedule keeps its own scope.
The model, effort and preset apply to future runs too. **Settings** opens
source scope, inspection, handwriting, strategy and publishing controls.
**Last course update**, at the top of the run log, includes the previous scan, results and source notes
for the whole course. **AI activity** has the detailed history.
The browser panel also has the inspector, run controls, plan, chat and orphan tray.

The native Mac reads available originals from disk. Its SwiftUI views use PDFKit,
AVKit and a local document reader. The signed-in Mac app uploads each scanned
PDF smaller than 50,000,000 bytes from the default course directory. A rename
keeps the same server copy. A replacement gets a new one after the next scan.
This works before processing and does not create a notebook.

On iPad, choose **Library → course → Sources** to read originals, download the
ones you pick and make notebooks from PDFs.
The iPad and browser use the shared PDF when available. Other files and
PDFs awaiting upload use the bridge's file server with a lecture ticket.
The browser can display PDFs, Markdown with maths and course links,
images, video and audio. `src/lib/pandoc-blocks.ts` handles converted tables and
layouts. The Sources chat can include the file list and context from the open
file, including nearby PDF pages. Check that selection before asking a question.

### Supplementary files

Some files belong with a course but aren't what the lessons are written from. They never wait to be
processed, never join a run and aren't counted as pending (`src/lib/supplementary.ts`). There are two kinds:

| File | How it becomes one | In the lessons |
| --- | --- | --- |
| Textbook | The Mac recognises it, or you choose **Mark as textbook** (PDFs) | Its sections join every week they match, whenever that week's pages are made |
| Anything else | You choose **Mark as supplementary** | Nothing. It stays with the course to open and read |

Both choices are in the file's **…** menu on the Mac, and in **Used for** beside an open file in the
browser. Your word counts over the Mac's, and stays when the file is replaced. **Not a textbook** has
a wrongly recognised file read like the week's others. A PDF you call a textbook needs no minimum
length. If it has no sections of its own, it is matched eight pages at a time.

A supplementary file has no say in the topics either. If it was processed before, its material leaves each
week the next time that week's pages are made. **Use in lessons** undoes the mark and brings back
what was read from it. The mark is on the file, so every device has it.

A practice sheet, a reading or a set of notes only reaches the lessons when it is processed. Mark one
only if you don't want it there. A week whose pages exist already gets a new book when
you regenerate the week.

### Provenance and removing a source

![Removing source A leaves B on a mixed page. A page with only A moves to the orphan tray with its ink. The file remains on the Mac.](figures/remove-source.svg)

Track [[provenance]] in each page's `data.sources` and each generated
element's `data-source="<source id>"`. **Remove…** previews usage by page
and removes only matching content. An emptied page becomes an **[[orphan]]**,
hidden across devices but recoverable with its ink via **Put back** in the
course tray. Move the original out of the Mac folder to prevent rediscovery.

## Step 1: the concept tree

**Propose concepts from the syllabus** submits a `pipeline` job (`concepts`).
The Mac spends a 250,000-character budget on admin files first. While at least
5,000 characters remain, it samples up to 3,000 characters from the first three
pages of each readable or problem file. Videos and interactive files are excluded.
The parser accepts up to 400 **[[concept]]s** with ids such as `C5`, `C5.1` and
`C5.1.2` (up to four levels) and a teaching week. An eligible helper can draft
objectives, definitions and weeks for the lead to reconcile.

You untick what you don't want and **Approve**, or say what to change and **Ask again**. Once
approved, **a concept's id never changes**: pages, ink, flashcards and study records are filed under
it, and a regenerated page finds its old page again by it. **Look for new concepts** later only adds;
approved concepts are kept as they are.

On the Mac, **Look for new concepts** samples the whole course even when you
have selected files for processing. The confirmation shows how many files are
eligible. Selecting a new subtopic selects its parents too. Clearing a new
parent clears its children. Approval saves your choices without writing pages.

For both course and week proposals, the Mac looks for a matching run in the
recent history. It compares the week or course, file versions, approved topics,
calendar, assessment and model settings. It estimates input plus output from a
complete usage report. It skips retries with feedback, model fallbacks and
ambiguous cache counts. Without a match it explains why usage varies. The
proposal shows the actual total when the run reported all its calls.

### One week's topics again

A first proposal can file a whole deck under one topic, or make twenty of a page of syntax.
**Process** keeps existing topics. To change them on the Mac,
choose **Work out topics again…** from the week's **⋯** in **Sources**. **Study ▸ Topics** has
**Work out a week’s topics…**, which asks for the week. In a browser, open the concept list under **Study pages** and
pick the week. You can also request a separate proposal for a new week.

While a review waits, the Mac shows that instead. Proposing a week's topics sends a `concepts`
job with `reorganise` (`bridge/topics.ts`). The model reads how every slide of the week's files begins and names the
slides each topic covers. Code asks once more if slides are in no topic, if several topics come
from the same slide, or if there are far too many. The review shows any slides still left out.

The model never gives ids. `applyWeekTopics` keeps an id only for the same topic in the same order,
gives new topics numbers never used before, and records which topics took over each old one. Nothing
changes until you choose **Approve only** or **Approve and rewrite Week N**. Then
`approveWeekTopics` in `src/lib/week-topics.ts` moves cards, study records, writing notes and saved
week matches to the new topics. `course.retired` keeps the old ids, so passages read before still
have a place. A page mainly about another week's topic isn't moved into this week. The week's files are marked to be read again. To read a week again without changing
its topics, select its files and choose **Reprocess**.
**Approve only** uses no AI tokens. **Approve and rewrite Week N** asks for
confirmation before saving the topics and starting file processing. The topics
stay approved even if that run stops. The app sends the approved week's files through
normal processing with the course's teaching mode, assessment, instructions and budgets.
The explicit file list skips automatic file selection. When proposing topics, the model
can link a topic to up to two existing topics confirmed to be in earlier weeks.

## Step 2: processing the files

In an existing course, press **Process** once in Mac or browser Sources to cover a new week.
In Balanced and Learning-first, the reader can use topics from the file's week or topics
that have no week of their own or inherited from a parent. When neither exists, **Next run**
names the weeks that need topics. The same job works them out from the selected files and
page ranges, then reads the material and writes the requested pages. This uses the run's
model choices and budget. Page publishing still follows the course settings.

`src/lib/course-jobs.ts` sends those weeks as `newTopicWeeks`. The Mac returns only
the additions in `newTopics`. The client saves them before any follow-up writing and stops
if the syllabus changed during processing. Scheduled updates and external tools still
require approved topics. Choosing files outside the scheduled weeks keeps the schedule intact.

A processing job sends the approved tree, source metadata and choices for this
run. See `PipelineRequest` in `bridge/pipeline.ts`. The client estimates the
work from these inputs before the bridge sees its local cache. Estimates are
ranges. A held file, reuse, retry or missing usage report can change the result.

### Choosing weeks and checking files

On the Mac, open **Settings** under **Course defaults**, then **Source scope** to choose weeks or **Inspect sources** to review individual files.
In the browser use **Study pages → Inspect sources**. Select **Only Week 1** to read that week's files. **Through Week 3** also collects
late additions from weeks 1 and 2. **All weeks** is the initial setting. These choices stay
with the course on this device, including scheduled updates. Ticking files narrows one update.

If paths include group tags such as L1, L2 or Lecture Group 2, **Lecture group**
lets you pick a group. **All groups** is the default. Shared and unmarked files stay
eligible. A label like Lecture02 or L02 is treated as a session number. This filter
applies before week matching, estimates, scheduled reading and maths transcription.
Page rebuilds also exclude other groups’ cached material. Check the included list
before processing courses that use L1 and L2 as session numbers.

An explicit Week 01, W1 or Wk 1 in the path assigns a file automatically. Turn on lecture
number matching for courses where Lecture01 means Week 1. Tutorial numbers, lecture groups
like L2 and dates alone do not identify a week. A limited update leaves
unassigned files waiting. Weeks detected from file names can be planned before topic
approval. A direct **Process** action can read a shared file using the approved topics
without changing the scheduled weeks. File holds, group filters and page selections still apply.

After topic approval, choose **Sort with AI** beside **No week yet** on the Mac.
The count covers eligible files shown under that heading, including files already read.
Search and filters narrow the list. Sorting leaves the originals, processing status and
ticks alone. Use **⋯ → Set week** on a file to see the evidence or change the week.

On the Mac or in a browser, **Assign weeks with AI** in **Inspect sources** matches
pending unassigned files. Tick files to narrow the pass or include one already read.
**Auto-assign after scans** defaults off. When
enabled, complete scans (including scheduled ones) match new material, plus
prior unmatched files on the first scan. Scheduled updates await matching and
recheck selected weeks. Manual scans never launch updates.

Matching covers the full approved syllabus. The bridge takes up to 6,000 characters
of schedule information from administrative documents, giving priority to timetables
and syllabuses. It sends up to 120 filenames together. AI picks a supporting row
from the schedule or week titles. The bridge checks the session number or title
against the filename and takes the week from that row. In CS1231S, for example,
Tutorial 1 and its answers go in Week 3. Week 13 can receive Tutorial 11 even
before that week has topics. Administrative documents provide context only.

Files that still need a decision, including lectures continued in a later week,
go to the content check. The Mac uses local extraction, OCR and saved transcripts,
skipping new maths and speech transcription. It respects holds and selected PDF pages.
`bridge/week-assignment.ts` groups identical fingerprints and page ranges. Batches
hold up to 12 files, with up to 1,440 characters per file for ordinary matching.
The model must quote 8–120 characters on the cited page and identify an approved
topic or a session with a unique schedule match. Split PDFs have extra checks below.

![A Week 5 update reads eligible Week 5 pages. Matching can still see other weeks and unassigned files remain outside the limited update.](figures/week-scope.svg)

**AI assigned** shows the schedule evidence or topic and any cited PDF page. Uncertain matches default to
review under **Unassigned**. Override via the week menu, block matching with
**Leave unassigned**, or retry with **Assign weeks with AI**. This device
reuses even uncertain decisions until the path, content, page selection, course instructions or syllabus
changes. **All weeks** can include unassigned files. Limited updates skip them.

**Reference only** and **Hold** retain originals without rereading them.
**Wait for replacement** requires a changed fingerprint. Replace in Finder
and rescan. Prior page selections require review after replacement.

Set week limits before starting. `src/lib/course-jobs.ts` applies
`src/lib/source-plan.ts` before submission. The bridge rechecks scope before
opening pending files, extracting text, transcribing maths or speech and
retrying failures. Only selected weeks supply topics and receive drafts,
writing and follow-ups. Their checked evidence remains available.
**Write next** changes order only. Scans and separate syllabus proposals
can still inspect files and headings across weeks.

**Check PDF** uses the same signed bridge connection as file previews. The Mac extracts
and caches text locally. `bridge/inspect-pdf.ts` counts possible new maths pages, cache
hits, OCR pages, sparse text and damaged characters. Compare a sample page with the
extracted text. A soft image or a broken symbol is a warning to check the original.
Counts precede syllabus filtering and can change as the cache fills. Identical files,
matching extracted text, similar export names and recordings with slides in the same
week are flagged for review. Different examples or annotations may make both files useful.

**Source quality and reuse** in Inspect sources on the Mac or web saves choices for
this course on this device. By default the selection removes exact copies with the same
week, file class and page range after applying holds and lecture groups. An explicitly
picked file can still be read. In All weeks, uncertain AI assignments wait for review.
The automatic planner reserves recordings when it selects slides for that week, unless
you give specific planning instructions. Each behaviour has its own override. The
damaged scan hold pauses a PDF before model calls when at least half the selected
pages have OCR with fewer than 12 characters or over one eighth broken characters.
This is separate from holding every mostly scanned PDF.

Enter PDF page numbers such as **4-12, 17** to include just an assigned chapter, even
under the book exclusion. Local extraction can read the whole PDF. Only the selected
pages reach image transcription and passage selection. Quotes, figures and solutions
are checked within those pages and keep the original page numbers. Each range has its own
cache entry and appears in the source's reading history. A partial PDF stays pending.
Choose a new range and assign the appropriate week when the next chapter becomes available.
The same pages are never automatically queued again. Enter **all** to return to processing
the file under the preset's book settings. Requests with week limits or chapter selections
require a bridge that understands them.

## Keeping usage down

![With the filter on, three OCR pages out of eight fall below the threshold. Four of eight trigger a hold even when the scan is readable.](figures/ocr-hold.svg)

Open **Customize** under **Processing & estimate** (Mac) or **Study pages**
(browser). These filters default off, persist locally per course and preset,
and apply to the next and scheduled updates.

- **Leave out PDFs in Books, Textbooks, Readings and References folders**
  also covers singular names, nested folders and short chapters. It keeps a
  textbook off the pages too. Estimates count exclusions. Excluded files
  remain available later and processed books can still supply citations.
- **Hold PDFs when at least half the pages needed OCR** can catch good scans.
  Inspect the original, replace with a searchable PDF or disable the hold
  and reselect.
- **New maths pages per PDF** counts selected Source-faithful pages needing
  fresh image transcription. Six permits one initial batch per PDF, zero
  holds files needing new readings and **No limit** disables the check.
  Allow up to three readings per page. Textbook mapping can spend calls
  first. Set total call or token limits separately.

The Mac reports each hold, leaves the whole file pending and continues.
Estimates include potentially held text because only the bridge knows page
contents and cache state. Empty text files and PDFs unreadable after local
OCR normally stop before model calls. Study modes can disable the damaged
scan hold to send originals. Standalone pictures need no text for indexing.

The bridge reuses checked extractions for pending files when the content, concept tree
and reading settings match. An explicit reprocess still starts a fresh selection.
For four or more topics, the bridge sends the reading model one table with the ID, label,
parent and week columns named once (`bridge/reading-input.ts`).
For long files it saves successful parts until the complete result is on disk. A retry
with the same inputs verifies those selections again locally.

For long documents and recordings, the model can return pairs of block numbers for
passages and answers. The Mac restores the text, verifies it against the source and
looks up page numbers and timestamps. For a partial block it can specify unique opening and closing words or quote it verbatim.
In Source-faithful mode the bridge removes white margins from maths images. On unrotated, searchable
pages it can also omit an introductory paragraph when both text extractions agree and
a clear gap separates plain prose from the rest. It restores that paragraph after checking
the transcription. Scans retain the full page. Select full maths pages to disable cropping.

Small PDF tasks from the same week and reading pass can batch up to three files
with at most six images for maths or 18,000 characters for text. Separate slots and image names keep
the results with their file. Each quotation must match that file. A missing slot is retried
alone. Choose separate calls to isolate files. For revised PDFs or shared slides, the
bridge checks the rendered pixels, text, scan status, figures, week and reading context.
It reuses complete local passages and self-contained questions. It checks neighbours
before reusing worked problems and skips reuse of uncertain images. Disable page reuse
to index revised PDFs afresh. Explicit reprocessing also bypasses reuse of page units.

For eligible Codex extraction and
transcription calls the bridge sends the text and images together, disables shell tools
and asks for JSON in a single turn. Malformed replies get one retry using files.
Both attempts count toward the run allowance. Writing and review retain their configured models.

By default two files are read at a time. Set **sources.readers** in the bridge configuration
to 1, 2 or 3 to adjust this. Readers share three model slots, including image batches of
up to six pages. After a quota or connection failure, the bridge allows one new reading
call at a time and restores one slot per successful call. Duplicate files sharing the
same content fingerprint take turns. Source order determines the final pages.

Set optional limits under **Settings** on the Mac or **Plan** in the browser. Zero means
unlimited. Open **Run log** on the Mac or **Inspector** in the browser to see reported
usage by stage, largest first. The bridge checks the limits before each call in a job. The token counter
adds reported input (including cached tokens) and output. It counts thinking once.
When a token limit is set the bridge starts one model call at a time, so the next call
sees the latest receipt. Local file preparation can continue concurrently. In-flight calls
finish and some providers omit counts. This is a soft limit per job,
independent of the provider’s rolling account quota. Raise or clear it under **Direct**
or the browser’s **Controls** to resume.

## Strategy and model roles

![Manual uses selected inputs, Assisted waits for approval of the proposed plan and Autonomous runs the plan immediately.](figures/plan-approval.svg)

**Edit strategy** controls source planning. **Manual** reads your selection.
**Assisted** requires approval before reading. **Autonomous** (default) runs
immediately. All three use the same course model settings.

Open the model under **Course defaults** on Mac or **Course model** in the browser
to search by model or account. Choose a model, select
**Reasoning effort** and save. **Auto** uses the model's own effort setting.
The buttons reflect the levels available for that model and login. When the
provider reports a default, it appears next to **Reasoning effort**.
The effort menu beside the model in **Next run** saves immediately for this course.
**Automatic** uses the task assignments below.

Under **Course default**, switch from **Primary** to **Fallbacks** and choose
**Add fallback**. Pick a model and login, then set its effort. Use the arrows
to change the order. **Course fallbacks** in the sidebar opens the same list.

Use **By task** in the Mac model editor or **Model & effort by task** in the
browser to change one task, such as **Transcribe maths**.
Pinned tasks keep their own model and effort when you change the course default.
Choose **Use course default** to remove one override or **Use for all tasks**
to remove all task overrides and their fallbacks. Use **Fallback** to choose
a backup for one task. The task tries it before the course list.
**Restore automatic** clears all overrides and fallbacks in the draft.

**Orchestrator (concepts and plans)** drafts the concept tree, plans reading
and checks coverage. A single model selected for all tasks also takes over
these steps. To keep that model for other tasks, add an orchestrator exception
and choose **Automatic**. The chat model is independent.

Enable **Save as pipeline default** and save changes to reuse the whole setup
across signed-in clients. It applies to this course and others following the
pipeline default. A course override stays local to the Mac app or browser profile.
Choose **Use pipeline default** to rejoin. The Worker stores the shared setup
in `ai.pipeline`. The client resolves it in `src/lib/course-models.ts` and
records the result with the job, including scheduled runs. Existing runs and
their follow-ups keep their original choices.

| Task | Model | Effort |
| --- | --- | --- |
| Orchestrate, propose concepts, plan reading and check coverage | GPT-6.3 Astra | High |
| Match weeks, outline and extract | GPT-6.2 Sol | Low |
| Transcribe maths | GPT-6.3 Astra | Medium |
| Write pages, summaries and study notes | Opus 5.5 | High |
| Verify claims | Gemini 4 Neon | Low for simple claims, medium for maths, longer excerpts or multiple citations. An explicit effort wins. |

Each role specifies model, login, effort and optional fallback. The bridge
checks availability per call and pauses if no choice works. Live routing
overrides saved roles for that job. The processing preset sets depth and commentary independently. Optional
escalation lets the orchestrator retry once if all extracted units fail
validation or break a tie between maths readings.

**Other models for the pipeline** controls whether the model proposing topics or
checking written claims can ask another model for an independent check. Open
**Sources → Settings** on the Mac or **Sources → Plan** in a browser. The same
controls appear in **Settings → AI models**. Consultations start off. Turn them on
and choose at least one model and login. You can limit each model's effort, how
many consultations run at once and how many each step can start. Turning them
off keeps your selection. The assigned model still does the check.

The Worker reads `ai.pipelineSubagents` when the bridge claims a job. This
permission applies to all courses, including those with task overrides. Chat has
its own list. The lead may share inputs with an allowed model and uses extra
quota for the call. On the Mac, **Consultation** in Activity identifies these
calls. Open one to inspect the lead's inputs or go to the pipeline settings.

For Balanced and Learning-first, the bridge assigns a short file locally when every
selected page starts with the same distinctive syllabus heading and there is no
competing week in the samples. It leaves scans and ambiguous matches to the model.
In Assisted or Autonomous mode, PDFs over 14 selected pages start with a short sample.
If the schedule already shows a continued session or the sample suggests a split,
the model gets up to 100 characters from each selected page. Shorter PDFs use
these page openings directly. Choose a chapter for PDFs over 120 pages. The bridge only accepts a split if disjoint
ranges cover exactly the submitted pages, each with a verified quote and topic.
In **Only Week 1**, for example, matching may consider the whole syllabus. Subsequent
maths transcription and reading receive only the eligible Week 1 pages, excluding
previously read ranges. A manual week assignment overrides a split.

Planning starts after applying the group, file, week and page selections. Exact
copies with the same week, page range and source class count once. With no saved
strategy, instructions or criteria, an unlocked selection of up to four PDFs and
12 known pages in total skips AI planning. Assisted mode still shows the choices
for approval. The local check flags topics without checked evidence, excluding
parent topics and ignoring unverified images as evidence. It cannot assess depth.

With **Require every eligible file in automatic plans**, the Mac keeps group, week,
page, hold and duplicate filters, then marks every remaining file for reading.
With Balanced or Learning-first, the Mac checks gaps locally when the model cannot
select a supplement. An actionable check includes recovered handwriting. A single
week keeps its order and passes teaching instructions straight to the writer.

For other large, uncertain or customized selections Astra receives
metadata, up to two short excerpts from cached text per candidate and a summary of
existing evidence. It proposes a reusable course strategy, coverage criteria and
a reason for each file. Edit priorities or lock the strategy to keep it unchanged.
In Assisted, review **Read first**, **Reserve** and **Skip**. The estimate covers
the original primary selection. Changes to the syllabus, eligible files, ranges or
processing settings invalidate approval. Planning and approved processing are
separate jobs with their own usage limits.

On default autonomous runs, padSync checks for missing evidence locally if there
is no reserve to read or a supplement would erase the expected savings. It estimates
the work avoided by skipping distinct files, counting at least one unit per file
and one per six PDF pages, rounded up. It keeps two units in reserve for planning
and checking. This is a heuristic. Saved priorities and explicitly approved reserves
take precedence.

When a deeper check is needed, Astra checks topic counts and short examples. A missing item can
trigger up to two reserve files per round for distinct topics within the approved selection. The default
is one round. Choose zero to report gaps only, or two for more evidence. Inspect
**Last source decisions** to see supplements, remaining gaps and the stopping reason.
Skipped and unused reserve files stay pending. Scheduled scans skip an unchanged
deferred set and reconsider it when later material arrives. A manual run can retry it.

## Lesson writing and source reuse

![Source-faithful processing can recover a supplied grading key. A derived practice answer cannot become one.](figures/grading-key.svg)

In Mac or browser **Inspect sources → Source quality and reuse → Lesson writing**,
choose how to use original material.

- **Balanced** (default) and **Learning-first** derive practice answers from
  printed givens. Learning-first encourages new examples. Missing keys or
  different answer-sheet expressions register as gaps. Open the question
  for working. The Lesson keeps original images when space permits.
- Both modes recheck likely proofs and risky calculations using the written
  question and working. Compare surprising results with the original image,
  since a second check can miss a transcription error.
- **Source-faithful** recovers supplied grading keys through separate maths
  transcription, handwriting controls and independent review of all claims.
  Derived answers never become keys. Reprocess files after switching modes.
  Rebuilding reuses saved evidence. Manual review decisions remain separate.

In the two study modes the bridge indexes text locally (`bridge/source-library.ts`).
It can directly cite short, clean matches to the syllabus. For scans, formulas,
figures and question or solution sheets, the writer gets original images without
a preliminary maths reading or handwriting review. A short list of plausible topics
in one approved week can share an image. If the scope is wider, a reader can route
unmatched images from short text hints. Files with unresolved pages stay pending.
The bridge sends each original once per batch. A lecture can use up to 48 slide
images in one writing call. Other batches, including question sheets, keep their
limit of twelve images. Longer files split in page order. The selected writer
must accept images.
For long books without explicit ranges, a complete match for
every selected leaf topic can replace outline mapping. Balanced selects up to five
matching pages per topic, Learning-first up to three. Explicit ranges and the
whole-book override take priority. This lookup uses words and syllabus labels.
Synonyms and sparse headings can still need the outline reader.

The writer can request one follow-up with up to four lookups and two images.
It can search the current concept, expand a checked excerpt, inspect a figure
or crop, look for related problems, consult retained explanations and check a
supported equation. Only IDs supplied for that concept resolve. The model
cannot select another path or page.

In Balanced and Learning-first, a subtopic can also cite up to six matching
passages, clips or slides filed under its parent or siblings in the same week.
They use spare room in its evidence budget. The Mac matches the subtopic label
against headings and text within the allowed sources and page ranges. Extracted
slide text helps find a match. The writer sees the original image and cites its
original page. Practice questions and answer sheets stay with their own topics.
**Render again** can use these matches from saved readings.

When the writer can cite only an announcement of a topic, the run points to the
outline and suggests checking later lessons. It cannot tell whether the class
has reached that topic. Missing evidence, such as unreadable givens or a
missing key, still appears separately in the run warnings.

**Keep plan capacity free** sets a reserve between model calls. The bridge uses
reported usage windows and known reset times, tries only configured alternatives
and otherwise waits for the reset. The default uses provider limits. Unreported
windows, stale readings and work already running can make the reserve approximate.
A login that cannot renew can be changed in recovery without repeating completed calls.

## Choosing a processing preset

![Saver skips the commentary pass. Moderate reads syllabus sections. High-performance reads the entire book in smaller chunks. All three check quotations.](figures/preset-choices.svg)

All presets verify quotations. Changing a preset keeps the same course models.

| Preset | Processing |
| --- | --- |
| Saver | Retain cited passages. Skip commentary and personal study notes. |
| Moderate (default) | Read syllabus sections of long books. Draft explanations and summaries, then check claims against sources. |
| High-performance | Read entire textbooks in smaller chunks. Wait for checked writing before display. Dense books can require many more calls. |

Weeks without ink can optionally publish plain source notebooks first.
Mac and browser save customisations separately per course. Changing presets starts no work.

### Reading a file again

On the Mac open the file’s **…** menu in **Sources** and choose **Reprocess this file**
(**Plan this file** in assisted mode). In a browser open the
file and click **Reprocess**. The action uses the current models and requests
only that file. Assisted mode still asks you to approve the reading plan.
The bridge selects passages again from the saved text and checks them against
the approved topics. Other files keep their readings. **Render again** only
rebuilds pages from existing evidence.

### Revise, or rewrite from scratch

A week's saved lesson can change in two ways. Both keep the readings of the files, and both
wait in **Review changes** even when nothing of yours is on the page.

**Revise** (`bridge/revise.ts`) changes only what you ask for, in the whole week or in one topic's
section. The writer gets the saved lesson with its blocks numbered, your words and the slides. For
one topic it gets only the slides filed under it and those its section cites. It sends back only
the blocks that change, and only those are checked. Code puts them in their places:

- Everything it didn't send stays word for word. The textbook's parts stay too.
- A block is replaced by all of what was written for it, or not at all. If the new words cite
  nothing or fail the check, the old block stays.
- Nothing is taken out while another new part of the section failed.
- When nothing changed, the job fails and says why, for example that the slides don't cover it.

Revise needs a finished saved lesson for the same slides. Without one the job stops before it asks
the model anything.

**Rewrite from scratch** has every section of the week written and checked again, with nothing
reused from the saved writing. Earlier revisions aren't carried over. A lecture whose rewrite fails
keeps the lesson it had. The textbook's parts stay unless you ask for new excerpts.

**Rebuild both pages** remakes the Overview and Lesson from saved readings and writing.
Use it for layout fixes and new checks. AI can still fill gaps or check textbook images.
Review a waiting proposal before starting another rebuild.

In Mac **Sources**, open an action from a week's **⋯** to see its scope and cost before it starts. The info button
explains the estimate. The local bridge checks the week's saved writing and textbook images
without starting a job (`bridge/week-estimate.ts`). A rebuild with everything saved expects zero
AI tokens. Missing image checks are estimated from previous checks per excerpt when available.
Repairs can change the total. Writing uses the same week's history, and an edit needs a previous
edit of the same topic or whole week. Choosing new excerpts adds selection work and can need
new image checks. When there isn't enough information, the panel says what is unknown.
The browser uses historical writing costs (`rewriteForecast` in `src/lib/pipeline-estimate.ts`)
because it can't inspect the Mac's saved files.

| Where | What to use |
| --- | --- |
| Mac app, a week's **⋯** in **Sources** | **Edit specific parts…**, **Rebuild both pages…** and **Rewrite the entire lesson…** |
| Mac app, an open page | **Actions**: **Revise section…**, **Revise Week…**, **Rewrite Week… from scratch…** |
| Browser | **Controls**: **Revise the lesson** and **Rewrite from scratch…** |
| Course chat | `/revise 5 what to change` |

The bridge saves a changed lesson before you see it. So the saved file also keeps the lesson it
replaced, under the job's id (`bridge/kept.ts`), for the last few changes. If you discard the review,
or cancel the job, its id goes on the course (`discarded`) with every later job, and the bridge
goes on from the lesson before it. A job that the bridge does again after a restart starts from
that lesson too.

In Balanced and Learning-first, a dated file can supply evidence for approved
topics that have no week. The bridge saves the file week with the evidence
for later page rebuilds. The approved syllabus stays unchanged. In lecture
slides, a continuation can use the enclosing topic of nearby matched slides.
An unresolved page no longer disqualifies a whole file. Reliable text can
still yield checked passages, and unmatched scans are reported separately.

If a teaching file yields no verified material, the run reports a failure
and keeps any previous good reading of that file. A schedule can still
succeed with calendar events alone. Older empty readings show **No matches**.
Try **Reprocess** with the current topics. If the file introduces a new
subject, choose **Look for new concepts**, approve the missing topics and
reprocess the file.

**Course fallbacks** lists the logins, models and effort levels to try in order.
A task's own fallback comes first. The Mac shows an API price estimate when one
model handles all tasks. On a usage limit the bridge retries the interrupted call
with the next enabled choice. Image calls skip Antigravity. With no eligible choice left,
even if the list is empty, the job waits for the earliest known reset or retries after
five minutes for an unknown reset. You can cancel while it waits. Completed model calls
are checkpointed on the Mac until delivery so the same bridge can resume a reclaimed job.
The bridge counts a call just before launch. If it stops mid-call, the reserved call still
counts toward the limit on restart. Raise the limit in **Direct** to allow another attempt.

## Reading live progress

![At position 7 of 10 the indicator counts six earlier attempts. Failures are reported separately. Concurrent calls can still be active.](figures/progress-count.svg)

`pipelineProgress` reads the latest valid `(i/n)` start marker and estimates
progress as `(i − 1) / n`. It reports failures separately. Concurrent files and
retries make this an estimate of progress, not a count of successful files.
Filters reflect the last applied results.

- **Auto** tracks the active call's original and PDF page. Older bridges
  match unique filenames. Selecting a file pins it. **Follow live** releases
  file and page pins together.
- **Live extraction** uses existing steps to show the batch, draft maths,
  passage titles and returned text. Original text is labelled while waiting.
- **Week draft** shows checked excerpts from completed files as provisional
  overviews and references without pictures or publication. Neither view adds
  model calls. **Follow live** returns to extraction.

When writing begins, the newest draft replaces extraction. The original follows
its first citation to the PDF page or recording time when available.

The workspace returns a fresh progress snapshot with every poll, including empty page deltas.
Active calls from the current bridge claim take precedence over an old usage message in the
progress log. When one parallel call waits and others continue, the run stays **Running**.
A manual pause shows **Pausing** until active calls finish, then **Paused**.

## Recovering an active run

In **Sources**, use **Models & recovery** while a run is queued, running or paused. The Mac
sidebar also has **Change model or recover**. Choose a login, pipeline model and effort.
Changing the primary sets OCR and extraction to the same model and clears the fallback list.
Adjust these independently before applying. Check the quota readings and their timestamps.
Automatic follow-up weeks inherit your choices. **Restore original models** rolls back the
override. **Settings for future runs** changes the preset for your next independent job.

**Apply** keeps a manual pause. **Apply & resume** lifts it. During a provider wait, **Apply**
alone lets an available replacement take the waiting call. Calls already in progress finish
on the old model. An unavailable login or invalid choice keeps work waiting. Reload models
and pick another login, or fix the login and choose **Retry now** to try again early.
This also lifts a manual pause. Neither action increases a call or token cap. To adjust
those, use **Direct** on the Mac or **Controls** in the browser.

A temporary connection failure gets one automatic retry after a minute when no fallback
can take over. The bridge remembers rejected choices and consumed retries on restart.
When several calls are waiting on the same model, only one tests it after a reset.
File errors stay visible separately. While reading, **Retry failed files once** adds
one pass over just those files after reading the others. Once the run finishes,
**Select only failed files** lets you review the selection before processing again.

## Estimates and reported usage

The panel estimates tokens for selected files, or all pending files when none are selected.
Input includes source text at roughly four characters per token, prompts, topics and repeated
evidence. Output assumes 10–35% of the text becomes passages, plus 400–1,200 tokens per
topic for explanations. Study estimates range from local indexing and combined writing to additional selection, images and targeted checks. Only Source-faithful includes a separate maths transcription scenario. Time estimates use the mean duration per stage after at least three
reported calls from matching jobs with the same selected model, login and effort.
Other stages assume 45 seconds per call. Estimates allow parallel work and exclude
waiting for login resets. The Inspector shows seconds per reported call. A cached
count above the provider’s input count is flagged and the cached share is omitted. Tool context, cached work, retries, personal
notes and extra agents can change usage. Subscription limits depend on the provider.

Neon checks claims and their cited evidence directly in the prompt. Large sets
are split between claims. Missing verdicts and unknown claim keys cause the
affected writing to be withheld. Only the final usage receipt counts for each call.

**Recent runs and token usage** shows reported input across pipeline roles (including cached
tokens), output and thinking per completed job. Follow-ups appear separately. Output can
include thinking, so avoid adding the two. Missing reports are marked, including partial jobs.
Thinking estimates use the last six jobs on this device and need at least three calls in total
with reported thinking for the same model and effort, covering every planned text stage.
Each stage’s average is multiplied by its expected call count.

## How the bridge reads a source

![Scanned pages use Vision for text. Recordings use Parakeet for timed words. Source-faithful maths can require a rendered page instead of flattened text.](figures/source-paths.svg)

A week can combine local matches, images, cached units and model extraction.
A short, clearly headed document can bypass planning and extraction calls.

1. **Fingerprint.** Rescan files changed since the last scan.
2. **Read by format.**
   - `bridge/extract.py` runs via [[uv]]. It uses [[pypdf]] for PDFs and reads
     DOCX and PPTX XML from their archives in document or presentation order. Read text and code directly
     and notebooks cell by cell.
   - macOS Vision [[OCR|ocr]] handles scanned PDF pages. Report their count for review.
   - Treat JPEG, PNG, WebP and still GIF up to 50 megapixels as single pages.
     Correct orientation, run local OCR and optionally attach the image for
     verification. Textless drawings can become figures.
   - Mac [[Parakeet|parakeet]] produces word and sentence timings. Processing
     time depends on the hardware and whether the worker is warm.
   - **Source-faithful maths transcription** (`bridge/math-pages.ts`). A PDF's text layer flattens maths
     (21/41 comes out as `21 41`, 10² as `102`) and turns formulas in maths fonts into noise. A page
     that looks like that is rendered and transcribed to Markdown with LaTeX. A long,
     unambiguous transcription matching the ordered PDF text including punctuation needs
     one model reading. Scans, broken glyphs, stacked expressions and uncertain matches
     still need two independent readings. Disagreement on variables, functions, digits, signs or layout triggers
     a third. Without agreement the page appears as its original picture. The bridge
     caches checked text and remembers three-way disagreements for automatic retries.
     Explicit reprocessing retries those disputed pages.
     Each reading also describes the page's pictures in its own words. The comparison leaves those
     words out. A figure without a caption passes them to the writer and the checker, marked as an
     AI's reading. The page never shows them as the source's words.
   - Without a whole-book override, explicit range or complete local match, **textbooks** of 80 pages or more are mapped to the concept tree
     (`bridge/book-outline.ts`): each section is *teaches*, *prerequisite*, *deeper* or *unrelated*,
     and only unrelated sections are skipped. The Mac saves each complete map of up to
     120 pages. A pending file can reuse it when the file, page samples, topics and
     instructions match. The Mac rechecks range coverage before reuse.
3. **Collect [[units|unit]].** Local indexing can supply passages and figures directly.
   When extraction is needed, the reader handles chunks of roughly 60,000 or 30,000
   characters split near page, heading or item boundaries. It can return the following.
   - **passages**: definitions, theorems, explanations, each with a role (definition, intuition,
     theorem, proof, worked example, application, pitfall, notation, motivation, summary) and a
     level (first look, core, deeper);
   - **problems**: title, marks, whether it's from a past paper, and its solution only if the file
     has one;
   - **exercises**, **figures** (a diagram, graph or table with its title and caption, only on pages
     that have pictures), and, from admin files, dated **events**;
   - for a recording, **clips**: stretches where the lecturer explains a concept, quoted from the
     transcript with start and end times; admin talk and chatter are skipped.
   Each unit names the concepts it serves, primary first.
4. **Verify quotations.** Ignore whitespace, curly quotes and hyphenation.
   Drop and count unmatched quotes and those without a tree concept. Record
   the actual page or clip time. Check that each figure and caption share a page.
   - **Solutions** must follow their own problem, belong to one question and
     respect question order in keys. Reject both swapped answers. Keep the
     question and log why a solution failed. Extend verified opening lines
     up to the next question. The reader points at a solution by its first and last words (in a very
     short file it copies the solution out). A wrong ending does no harm if the opening words are there
     exactly once. If they aren't, keep the page the solution starts on. For a PDF, the Lesson then
     shows a picture of that page. It does the same when that page's maths couldn't be read reliably.
   - **Separate keys.** `bridge/pairs.ts` pairs same-folder files such as
     `tut05qns` and `tut05ans_post` or `… qns` and `… solns`. Process each
     independently. Transfer solutions at writing only for unique two-way
     statement matches. Keep Q01.9, Q01.10 and Q2(b) distinct. Reject conflicting
     numbers, functions, signs or operands. Withhold partial answers such as
     “By the quotient rule…” and inspect warnings and originals for missing keys.
     Rebuilds recheck saved extracts before writing, rendering and grading.
5. **Embed JPEGs.** Crop figures to at most 900 px wide and save a 640 px
   key frame per lecture clip for self-contained pages.
6. **Cache** units, text, figures and checked writing in `.padsync`. Reuse
   depends on file identity, pages and reading settings. Moving a file can
   preserve work. Syllabus or range changes and explicit reprocessing can
   require a fresh pass.

The Lecture tab plays recordings in `~/Lectern/library/<CODE>/` with transcript
subtitles. `bridge/lectern-export.ts` merges consecutive passage clips for the
same primary concept into a chapter. It reuses a curated recording if durations
differ by less than two seconds. padSync recordings use fingerprint-derived ids.

![A complete solution can fill a missing key when the question matches uniquely in both directions and labels agree where present.](figures/answer-match.svg)

## Handwritten solutions

Before Source-faithful processing, set **Inspect sources → Handwriting verification**
and choose an image-capable reader. Reprocess older PDF pairs together once
to index reviews. Typed keys still use text matching. Unpaired scans, missing
checked questions or separate answer booklets with mismatched page numbers
can require the original PDF.

| Mode | Automatic use in grading |
| --- | --- |
| Economy | One clear reading beside a matched printed prompt. Keep uncertain results as pictures. |
| Balanced (default) | Two independent readings agree on the question and final answer. Retry a disputed answer once if the budget allows. |
| Strict | Also require the local calculus check to confirm the result. Unsupported notation goes to review. |
| Manual | Hold each recovered handwritten answer for a person. |

**Handwriting detail** defaults to Complete working with Balanced verification,
including on saved plans without a detail setting. Choose Automatic to use
Complete working for paired exercises containing maths and Standard otherwise.

| Detail | What the reader keeps |
| --- | --- |
| Answers only | Final answers and correction warnings. |
| Standard | The full reading when both copies agree line for line, or the agreed answer. |
| Complete working | Each transformation, condition, substitution and side calculation, in order. |
| Archival | The same steps plus positioned notes and crossings-out for inspection on the original image. |

The Mac compares the printed pixels of corresponding admitted pages. When they
line up, it keeps a picture of the original, reuses the checked topics and reads
the handwriting around each exercise. Overlapping margins preserve fractions.
A possible next-page continuation needs two agreeing readings and symbolic
confirmation. A correction or a failed calculus check holds the answer even
when two readers agree.

For detailed readings, the second reader sees the ink with matching print
removed when the pages align. The Mac uses whitespace to locate bands of ink
and compares steps by position, order and mathematical notation. A confirmed
step has two matching readings. Equivalent forms agree algebraically but still
need a visual decision. Uncertain steps lack a second reading. Conflicts have
different readings or a failed check. The page keeps agreed steps and marks
gaps while disputed text stays out of grading. An answer can be correct even
when an intermediate sign is wrong. The local checker handles a limited grammar of rational
limits at infinity and derivatives, including some implicit second derivatives.
It can return unknown. Course content is never executed.

**Extra readings per dispute** allows zero, one or two extra looks. The Mac
batches disputed steps into enlarged crops without showing the candidates to
the next reader. With model roles and escalation enabled, the first uses the
orchestrator (Astra by default). Persistent disputes can go to the writing
model (Opus by default). The default allowance for automatic retries is
48,000 reported input and output tokens per run, checked between calls. A
call can finish over budget. Economy makes a single reading. A prompted
reread is separate. Page rebuilds reuse the cached steps and decisions.

![In this example one reader sees minus three and another sees plus three. Compare the sign with the original before using the answer to grade.](figures/handwriting.svg)

Open **Review handwriting** in Mac Materials or **Handwriting** in web Sources.
Compare the crop with the question,
enlarge a step and select or edit the disputed symbol. Confirm suggested
signs against the original and require a passing local check. Approve the
solution or keep only the image.

The Mac rechecks supported edits and answers. Failure returns them to review.
Unknown means unverified. For **Reread selection**, turn on **Mark a detail** on
the Mac and circle the symbol, or drag a rectangle on the web.
The model receives the surrounding question and returns a proposal for review.

Other questions and weeks can proceed. **Render reviewed weeks** on Mac or web
applies saved decisions within scope. Existing pages change after render and apply.

The Mac stores indexed crops and readings in `.padsync/handwriting`. The
`mathreview` sync row carries the thumbnail, checked question options, readings
and decision. A decision is bound to the source pair, page, crop pixels,
question IDs and week. A new reading of the same marked detail requires a new
request. Changing course group or week limits which reviews the Mac applies.
Rendering reviewed weeks preserves supported cached commentary and makes
no new writing calls. An explicit reread uses the model. The result size limit
prioritizes pending reviews over optional previews. For a large queue, apply
edits and render individual weeks to load the next previews.

Run `npm run check:devices -- handwriting` against a private local Worker to
check two signed-in clients editing one reading. The calculation and cropping
helpers run locally with pinned Python packages via `uv`.

## Step 3: writing the pages

![A changed source formerly served weeks 3 and 4 and now serves 4 and 5. Rewrite their union, including week 3 where the source was removed.](figures/affected-weeks.svg)

`bridge/compose.ts` indexes each unit under every concept it names. Rebuild
weeks served by new units or a changed file's old units using all active units.

- **Overview** (before lecture, Survey and Question) flags **High priority** topics.
  It follows the Lesson's section order for weeks with flexible headings and the
  supplied priorities for other weeks.
- **Lesson** (after lecture) brings the sources and problems for each concept
  together. Its code name is `reference`, in ids such as `linalg/w01/reference`.

In Balanced and Learning-first, `bridge/lecture-decks.ts` groups approved slide
images by file within a week. Each lecture gets its own writer call and its own
source IDs. File names, the first slide heading, course name and topic labels
help identify the subject. For example, a linear algebra lecture and a MATLAB
lecture in the same week can use different layouts.

- For maths, the writer chooses headings, order and which approved concepts
  each section covers. A concept can appear under several headings. Each
  heading appears once on a relevant concept's pad. Other tagged concepts
  point back to it. For a topic taught entirely under another heading, its pad
  can show an excerpt and a self-check that cite its own slides. The report
  counts it as covered jointly. A heading alone can't close a gap in the evidence.
  When a topic returns and has no other suitable pad, its
  sections stay together. The approved IDs still anchor ink and study history.
- MATLAB and other technical references keep the supplied concept headings.
  Other recognised decks default to this layout. Question sheets, solutions
  and book material keep their separate handling.

Each finished lecture is saved on its own, even when another call in the week fails. A run limited
to some weeks doesn't write from another week's pages, even those filed under one of its topics. That
page's own week teaches it.

The writer receives printed result numbers from readable slides. When the writer
omits a number, the Lesson adds it with the cited source, including on a rebuild
of saved writing. Several blocks can cite the same slide. `resultPlaces` in
`bridge/pages.ts` compares their words with the printed statement and puts the
number on the closest one. It adds nothing when a block already opens with that
number, or when no block seems to state the result. The bridge skips OCR text and
protected sources when extracting numbers.

The weekly summary draws on the assembled previews and short passages about
decisions in the Lesson. The writer is asked to give the test and consequence
for each outcome in both the summary and the week's one idea. A specific
weekly title can replace the broad subject heading when no week label was supplied. Other material can share
a call across up to seven concepts within the evidence budget. A single fresh
batch outside the lecture path can include the summary in the same call.

1. **Per concept**, the writer gets the sources, problems, your feedback and any instructions you
   entered for the job. Near-duplicate sources appear once with an "also in" note. In Balanced and
   Learning-first the writer also gets **How you're assessed** in your own words. Learning-first
   tells the writer you prefer more original examples.

   The writer decides how to explain the material. There is no required sequence, example count
   or practice quota. The page format supports cited explanations, source excerpts, comparisons,
   pitfalls, worked examples and recall questions. One rule covers the examples it does work
   (`WORK_EXAMPLES` in `bridge/compose.ts`): use the source's own classes, values or cases instead of
   letters alone, derive the result, and show a case that fails when the source has one. It heads each
   *Worked example: …*, which is how the code finds them. The Overview can include a preview, a question
   with a hidden answer and a line about what to watch for. *Check yourself* in the Lesson opens with that
   question, so the writer is told not to ask it again there. In Balanced and Learning-first each
   exercise on a course question sheet still gets its own solution. A hint, when supplied,
   opens separately from the answer. The reviewer rejects a hint only if it is false.
   *Practice from sources* and *AI practice* both keep the question visible and
   the working folded. Neither supplies a grading key. The writer's valid recall
   questions survive both section parsing and joining long sections.

   A deck over 48 slides or another batch over twelve originals is written in
   **parts** of about the same length.
   `bridge/parts.ts` moves each cut a page or two, using the slide titles, so that a new idea opens a
   part and a worked example isn't split, with one part more if there is no other way. Each part's writer gets the headings the other parts teach,
   so it builds on them and doesn't explain them again. Lecture parts retain
   their separate previews and checks. For other batches `appendBlocks` joins
   the sections. A retained section that large with no part count is written
   once more, and so is one whose parts
   weren't in the lecture's order (`outOfOrder`). Its earlier writing stays on the page until the new
   one is written and checked, for example when a usage limit stops the run.

   Explanations, questions, hints and answers support Markdown. In a table with a `|---|` row, a bar
   inside a formula or code, as in `|k|` or `a || b`, doesn't end the cell. Code between matching lines of
   three or more backticks or tildes keeps its line breaks and indentation, including in an
   Overview question. Use a longer outer fence to show code containing shorter fences.
   `bridge/code-fences.ts` keeps comments and strings out of the checks for missing pictures or
   references to other pages. A short field containing code has room for up to 3,000 characters,
   like a full explanation. `wholeText` cuts long passages outside formulas and code blocks.

   Long answers full of maths sometimes arrive as broken JSON. `repairJson` in
   `bridge/pipeline-opt.ts` puts back the doubled backslashes and line breaks. An answer that still
   can't be read is asked for once more, and its text is kept with the step.

   In Balanced and Learning-first, the writer can also place up to five **drawings**. Each is a
   tight crop of a supplied page, set beside the sentence that explains it. When a page teaches with
   a drawing, the writer is asked to show it and say what to look at, and to leave out logos,
   decoration and pictures of plain text. Answer pages are never cropped.
   `cutDrawings` in `bridge/pipeline.ts` cuts them from the PDF and keeps them in the
   course's `.padsync/figures` folder. Each box gets a little room so that no label is cut in half, and
   `without_scraps` in `bridge/ink_math.py` then removes any edge of a neighbouring drawing that it caught.
2. **The week** includes a summary, why it matters and the week's one idea.
   The writer also proposes an application that changes the givens. The bridge
   compares it with this week's questions and saved applications from up to
   twelve nearby weeks. It asks once for a replacement if it spots a repeat
   and drops a repeat that survives the rewrite. The same pass can request
   a missing case in a summary about solving linear systems. In Balanced
   and Learning-first, if the reviewer rejects a summary or the week's one
   idea, the writer gets one attempt using only the surviving previews
   and their sources. The revised text must pass another check. A reviewer
   checks its question and answer together. Only the Lesson shows it, with
   the answer folded. The Overview keeps the earlier refresh questions.
3. **Checks** match citations to the supplied material locally. Balanced and
   Learning-first also run supported symbolic checks on derivations. A detected
   mismatch removes the claim. An unknown result gives no assurance. Routine
   explanations and examples can pass without a second model.
   The writer can flag uncertainty. The bridge also looks for claims about grading,
   official answers and exam requirements. It sends these claims with their own
   evidence to the reviewer, including cited images where needed.

   In the same two modes, `bridge/reasoning-review.ts` looks for proof arguments,
   implicit and higher derivatives, case or domain changes and long chains of
   equalities. Short true/false arguments and counterexamples also qualify.
   The next ordinary processing run checks newly eligible arguments in saved
   lectures without rewriting them. A cache-only rebuild makes no such call.
   These rules can miss arguments or flag a routine one. The reviewer
   reworks the selected claims from the stated givens and checks individual
   steps, including proof hypotheses and exceptions. The checker sees the preceding
   definitions and equations and up to two following blocks that share a
   citation. These can complete an argument. The reviewer still checks the
   reasoning independently. A theorem statement can stand on its own even
   when the source gives no proof. When a maths check rejects a step for missing givens, the bridge
   can recheck it against the original images. Only an explicit pass restores it.
   If a rule itself lacks a condition, a picture cannot fix the wording.
   The writer can correct a short phrase in up to four new explanations.
   Each correction needs a fresh check against the original sources.
   The bridge batches text
   separately from required image checks so a text-only reviewer can check
   the maths. Image checks then go to the planner's model, or the writer's if the
   planner can't read images either. A batch with reasoning requires an explicit verdict for every key.
   If the check can't run, the bridge withholds new writing in that batch and
   retries on the next run. Text from a saved lecture stays on the page until
   a check rejects it. A rejected
   preview removes summaries that depend on it. Source-faithful requires a
   completed independent check for every new claim. Citation matches alone
   cannot establish correctness.
4. **Reuse.** The writing cache considers the evidence, teaching mode, review
   configuration and writing instructions. A changed note can invalidate one
   concept while the rest of the week is reused. A cache hit does not mean
   the bridge inspected the original again. The bridge also indexes writing
   by evidence alone for the time budget below. An exact match from the
   previous policy can serve as a draft on the first processing run with
   targeted reasoning checks. The bridge checks the draft before caching
   it under the new policy. A cache-only render cannot approve it.

Practice needs an answer for every part. After pairing question and solution
files, Balanced and Learning-first use the original question to solve any
missing parts. A separate review must confirm the questions and accept each
new answer. The Lesson labels the working **AI solution** and keeps it out of
the grading key. Rebuilding can reuse checked working for unchanged questions.
If an answer is still missing, the original question stays with the sources
and is skipped in practice and review. Source-faithful never fills a gap with AI.
An ungraded question in lecture material can also anchor a labelled derivation in a study mode. A matched solution
can support an explanation even when no separate lecture prose is available. A late
practice sheet can update the questions without rewriting stable paragraphs. When
passages change, the writer receives new excerpts and code retains blocks whose cited
sources are unchanged. Checked blocks are keyed by the complete evidence, including
the solution beyond the quoted excerpt, its location and the source file identity.

Each lecture caches its checked sections together. A change to its images,
layout, topic index, feedback, assessment or reviewer invalidates that entry.
To change a saved lecture without writing all of it again, see
“Revise, or rewrite from scratch”.
A later week can reuse the first checked recall question for a topic without
loading earlier slide images. A failed review leaves the affected writing
eligible for another attempt.

#### A second look

Code reads every new section before the claim check (`bridge/second-look.ts`). One more short call
fixes a section that has any of these faults:

- a sentence or exercise left out because its citation was wrong
- a practice, recall or prediction question missing an answer or a labelled subpart
- a sentence that sends you somewhere else, or says "this part"
- a picture talked about but not shown (a table or formula in the same block counts as shown)

The model sends only the missing blocks and where they go. Code keeps them if the section then has
fewer faults and retains the earlier content. The absence of an example, practice question or
recall prompt never triggers a repair. This runs in Balanced and Learning-first on new writing.

A week's concepts are written a few calls at a time (`sources.writers` in `bridge.json`, default 2,
at most 4); each batch's result is read back in order, so the pages are the same whichever finishes
first. The same setting limits how many of the textbook's calls run at once.

#### Diagrams beside the explanation

In Balanced and Learning-first, a separate pass looks for steps you have to picture even when
the text never mentions a drawing. For example, the angle between two vectors makes a triangle
when you join their tips. The Lesson shows why the cosine rule and a dot product give the same
squared length. When the following explanation compares signs, three sketches show the angle
passing through 90°.

For an existing week, choose **Render again** in **Sources**. When the checked writing still
matches, padSync can add diagrams without writing the Lesson again. Preview changes to a
published page before applying them. **AI diagram** marks the new drawing and caption. They
share the paragraph's sources, work offline and stay out of the Overview and grading keys.

`bridge/lesson-diagrams.ts` reads the visible explanations in batches. It skips questions,
answer sheets and passages already beside a drawing from the same source page. It never sends
personal notes or folded solutions to the illustrator. The model proposes labelled shapes and
a caption for each useful illustration. There is no weekly quota. `bridge/lesson-svg.ts`
checks the coordinates and writes static SVG. It also constructs the vector triangle and
sign comparison directly when it recognises the cosine identity.

Each batch of model proposals gets a separate check against its passages, with a rendered
image when the Mac can make one. Only approved drawings appear. A failed check leaves the
writing intact and can be retried on the next render. The bridge remembers accepted sketches
and decisions to skip a passage separately from the writing. Unchanged passages can reuse
them without a model call.

### Pages sooner

The Overview goes out as soon as the week's writing is checked, usually about halfway through a
week. The Lesson adds the textbook's parts, **For you**, diagrams and
activities, which are made side by side (`addTextbook`, `writePersonal`, `addDiagrams` and `addActivities` in
`bridge/pipeline.ts`). The result holds the very same Overview, so nothing you wrote on it is up for
review when the run ends. Both pages still come together when you revise or rewrite a week, when the
run is out of writing time and a week comes from the cache alone, and for a padSync that can't take
pictures apart from the page.

The bridge logs *ready after N s* for each page, counted from when it took the job. Between those
lines are the steps it waited for. `scripts/two-device/first-page.mjs` measures the whole way from
**Process** to the iPad, with a made-up course and a stand-in for the model.

![In this example week 5 starts before minute eight and finishes at minute ten. Budget checks occur between weeks, so week 6 can wait for a follow-up.](figures/writing-budget.svg)

`src/lib/urgency.ts` starts with current and upcoming weeks. Adaptive plans
and live controls can reorder them. Check the default eight-minute budget
between weeks, letting active calls finish. Later weeks can use cached renders.
Weeks without ink can publish sources before commentary.

On result delivery, `chainedWeeks` in `src/lib/course-jobs.ts` queues unfinished
weeks, plain pages awaiting commentary and stale writing. **Study pages** labels
follow-ups. After 20 automatic follow-ups, use **Render weeks …**.

**Lecture clips** in Balanced and Learning-first use local cleanup. When syllabus
headings match the transcript, the bridge selects up to three timestamped clips
per primary topic. If nothing matches, the passage reader selects clips.
In Source-faithful the model removes false starts and fillers and splits run-on speech
into sentences, and code accepts the tidy-up only if it deleted words and changed punctuation, never
added, changed or reordered a word, and kept every negation and number (`bridge/clips.ts`).
Otherwise only obvious fillers ("um", "the the") go. The words as spoken stay folded underneath.

What the pages contain:

| | **Lesson** (`cs1231s/w05/reference`) | **Overview** (`cs1231s/w05/overview`) |
| --- | --- | --- |
| Top | A key: shaded blocks are sources word for word; plain text is the AI's, with the slide or passage it rests on under it; amber blocks are the textbook | *Week N at a glance*: summary, why it matters, *Short on time?* (three questions to guess, in weeks with more than three), a map of the week's concepts and the earlier ones they build on, one refresh question per earlier concept, and the week's biggest past-paper question, not to try yet |
| Per concept | The blended explanation (lecture clips with their key frame and a ▶ that plays it in the Lecture tab), *Check yourself* (answers folded), *Problems* with folded solutions, *From the book*, *More from your sources*, *Also uses* | The preview, a figure, key frame or drawing, *Guess before the lecture* with *Check your guess* under it, *Watch for in the lecture*, *Your questions* |
| Last section | **Consolidation and Review** (`review-wNN`): the week's idea, a checked new case when available, how concepts connect, what past papers ask, *Can you do these now?* with each question in its drop-down, a problem from each earlier concept, and the week's book pages that belong to no single concept | — |
| Solutions | Checked source solutions can become grading keys. Practice derivations remain labelled separately. | — |

*Short on time?* favours questions about the week's key idea, rationale and
high-priority topics, rotating across groups. A map with no connections or long
labels becomes a list with the full topic names and earlier links. A prediction
shows a picture when needed for the question and skips automatic illustrations
that might give away the answer.

Every picture of a week is on its pages: there is no size to fit (see *Nothing to look up*, below).
Only an app that still needs pictures inside the page has a limit. There a section keeps four
drawings, then two, then none, and one warning on the run names what was left out.

On the Lesson, each concept's section ends with:

- **What was missing, found** (only when its own sources lack something). Code looks in the
  concept's other files, then the nearest concept that has it (one its sources also need, a linked
  concept, its parent, then what the week builds on), and puts that piece here in a drop-down. The
  textbook's block counts too. In Balanced and Learning-first the writer can add an original
  example. An example the writer worked from the sources also counts, and so does a solved problem under
  *Practice from across the course*. Only what the section really lacks gets a line: *Your course's
  files have no worked example for this.* A slide shown whole may well have it, and nothing read it
  for that, so a concept with one gets no such line.
- **How this section was made** (folded): how many sources the writing was given and how many more
  were folded away or merged as near-copies, how many claims the check rejected and sentences were
  left out for citing nothing, and the reading time. What was taken out is **counted, never quoted**:
  page text reaches the AI's context and search, and a rejected claim is one the sources don't
  support. The words and the check's reasons are on the run's steps (see *Watching a run*).

The Overview's *at a glance* section has the same fold for the week's summary.

### Nothing to look up

You never have to leave a study page to find what it talks about. The page has it in sight, or in a
drop-down right where it's needed:

- **Sources.** Under each AI sentence, a drop-down holds the slides, passages or questions it rests
  on, one drop-down per file. Each source appears once in a section, where it's first needed. When one
  is on the page already, all the sentence's sources are listed after it, with their pages. A
  sentence that points at a picture ("the diagram") has the drawing beside it, or the whole page
  above it when it rests on one or two. A cut-out drawing never replaces its page, which still opens
  under the sentence.
- **Slides and solution sheets** are shown as pictures of the page, never as "see the original".
  A question whose solution is known only by its page has that page's picture under *Solution*.
- **Questions** keep their answers beside them: *Check your guess* is on the Overview itself, and
  *Refresh first* has each earlier concept's question with its answer. Hints and answers
  open inside the question, leaving the working on the pad in place.
- **Wording.** Every writer is told the page must stand alone. `bridge/self-contained.ts` then
  removes words that only send you elsewhere ("see slide 14", "ask your tutor"), and lists anything
  left, such as a sentence about a picture that isn't there, in the run's notes.

A week's pictures can take several megabytes on their own, so they
**travel apart from the page** (`bridge/pictures.ts`). The page names each picture by its content
(`src="#picture-…"`). The bridge sends it once to `/api/bridge/jobs/:id/pictures`, and the app puts
it back through `/api/jobs/:id/pictures` (`src/lib/run-pictures.ts`) before the page is previewed
or saved. The notebook then holds every picture itself, offline too. A page waits for all its
pictures. If the connection drops while the app collects a finished run, the result stays
in **Review** in Sources. Reopen the review once online to apply it without another model run.
If the pictures have expired, render the week again.

A picture in sight is a JPEG up to 1,100 pixels wide, because the page's printed PDF can keep a
JPEG as it is. One that starts in a drop-down is a smaller WebP. A section over 2 MB continues in
another (`C1~2`) that sits right after it. Each piece gets searchable text
from its own content.

### The textbook

A textbook covers every week, so it is never read as one more file. Put it anywhere in the course
folder. Nobody files it under a week or types a page range (`bridge/week-book.ts`,
`bridge/textbook.ts`).

1. **Finding it.** A PDF of 150 pages or more whose name isn't for one week or lecture is a book if
   it has numbered sections or bookmarks. In a Books, Textbooks, Readings or References folder 80
   pages are enough. Slides, admin files and answers never are. The first run that finds it labels
   it **Textbook** in Sources, and you can mark one yourself. From then on it has nothing to process (see
   “Supplementary files”). **Hold** keeps it off the pages. Source-faithful runs
   treat it as an ordinary file.
2. **Reading it once.** The Mac takes its sections from the bookmarks and the running heads. A scan
   gets local OCR. No model is called. Page numbers are the printed ones, worked out from the pages
   around each one, so a block says *p. 41* and an answer *p. A11*, as the book does.
3. **Matching a week.** The same numbered result in both ("Theorem 1.2.12") counts most, because a
   lecturer who teaches from a book keeps its numbers. The matcher keeps exact section
   headings too, even alongside another section's numbered results. A match by word
   similarity needs evidence for the section's subject in the week's material. A week takes
   at most two books and 120 of their pages.
4. **Choosing the parts.** A model sees those sections' numbered lines (down to a lone `x = 4` or a
   row of a matrix), what each concept's section already covers and works through, and what the
   writer said the course's own files don't give. It fills those gaps first, and names the lines worth
   having: a definition the slides skip, a proof they only state, a worked example, exercises with
   the answers printed at the back. The choice is cached. Across all batches and
   books at most four selections are featured per concept, favouring variety
   and practice with answers.
5. **Showing them.** Code crops those lines out of the book's own pages. Nothing is retyped, so a
   scan's garbled formulas never reach your notes. A scan's text can miss an equation or a drawing
   altogether, so the model can't name it. Where a part runs on to the next page or column, the crop
   reaches the page's edge unless other text is in between. An edge that would slice a matrix or a
   fraction moves out to the next blank row. Blank space above and below is trimmed off.
6. **Keeping drawings whole.** `drawings_in` in `bridge/extract.py` finds each page's drawings by
   their ink, and `figuresOf` gives each its caption. A drawing the crop would cut is shown whole,
   without the text beside it. If only its edge reaches in and the chosen lines never name it, it is
   left out. A figure the lines do name ("Figure 1.2.6", or an exercise's "accompanying figure")
   comes along from elsewhere on the page. Up to two come from the matched sections' other pages.
   Pieces of one stretch of a page are joined into one picture (`joinBoxes`), so nothing shows twice.
   A crop stops at words beside it that weren't chosen: the other column, or the text next to a box
   of history. A page of matrices counts as two columns where no line runs across it.
7. **Looking them over.** A scan's text can't say what a picture looks like, so a model that sees
   pictures checks every cutting (`bridge/book-check.ts`). It gets one sheet per part and reports what
   is cut through, missing, repeated, out of order or from something else. For a faulty part it then
   gets the whole pages, with rulers and the old boxes drawn on them, and says where to cut instead.
   The new cutting is looked at again, twice at most. A part that still isn't whole is left out with
   a source note, because its pages are under **Book pages** anyway. The answer is kept by the chosen
   lines' boxes, so making the pages again asks nothing. If no model can look, the page shows the
   other cuttings as code made them and keeps unchecked practice under **Book pages**.
8. **Completing practice.** The reviewer lists each visible exercise and subpart,
   including any neighbours in the crop. It searches the section’s answer pages for
   missing keys. New crops are checked against the question before use. If the
   book shows 19 and 20 but only answers 19, the writer solves just 20. A separate
   reviewer sees the same pictures and must approve all of 20’s parts. Printed
   answers and AI working open separately. If review fails, padSync tries a smaller
   crop with just 19 and its printed answers. If it cannot isolate that exercise
   and confirm the match, the original page stays under **Book pages**.
   Older checks that only matched exercise numbers need another look on the next
   writing run. A cache-only render cannot approve a new set.

They go under **From the book**, in amber blocks apart from the course's material. Definitions,
explanations, examples and practice are in sight. Proofs and extras are folded. So is practice on
something the lesson doesn't teach, such as traffic flow after a lecture on row reduction: the look-over
marks it, and it is titled **Beyond your slides · Practice**. Up to 12 whole pages fit
in each drop-down. For longer readings the Lesson keeps the start of each matched
section and every page selected for an excerpt, including a failed crop.
Sections with no excerpts stay complete. Asking for full books keeps every
matched page. These pictures are part of the notebook, so
the page never opens the book's own file, on any device.

*How the textbook was matched*, at the end of the Lesson, names the book, its sections and how many
pages. The Overview says nothing of the book, because it is sent before the book is looked at. If the
writing time ran out first, the week is queued again.

### For you

![With unchanged evidence, a new study gap refreshes the personal block while the shared explanation stays in place. Closed gaps remove the block on the next render.](figures/personal-block.svg)

Every page job sends open gaps, misconceptions and questions in `study`
(`pipeline.json`, `src/lib/for-you.ts`). A separate Mac pass, `writeForYou`
in `bridge/compose.ts`, appends a `data-personal` block to the concept's
Lesson section. It addresses open items using cited explanations, up to two source excerpts,
misconceptions and up to two optional recall questions. Hide the block
if any sentence fails the usual source check.

Cache by evidence and open items, separately from shared writing.
`maybeRefreshForYou` rerenders affected weeks on dialogue changes at most
once every six hours per course, only while no course job is running.
Personal-only changes bypass preview (`onlyPersonal` in `src/lib/pipeline.ts`).
Closing all gaps removes the block on the next render but preserves the record.

## Step 4: back in padSync

The submitting client reconciles final results with notebooks published from
checked snapshots. Holds and manual review can leave new pages pending.
Calculate impact before modifying existing work.

On the Mac, **Preview changes** in **Sources** or **AI activity** opens the review, and
applying or discarding the last proposal returns to **Sources**. Choose a proposed page to
read it and expand **Section details** for the individual changes. The panel
calls out sections leaving the page and files that failed. **Apply proposal**
applies the whole proposal, including pages you are not viewing. If the impact
has changed, refresh the preview before applying. Previewing, applying and
discarding use the saved result and cost no AI tokens.

- **Pages.** Create one notebook per page in the course folder. Match
  `padsync-doc` to `notebook.doc`, then match sections by `data-concept`.
  Replace print, title, sources and solution while retaining section id,
  pad and ink. Add sections for new concepts. A removed concept goes to the
  orphan tray if its section has live strokes, text boxes, pictures or pad blocks.
  Soft-delete empty sections with the same `orphaned` marker. If the first
  stroke arrives later from an offline device, the section appears in the tray.
  When a concept returns, reuse its section id even if that stroke is still
  offline. Sections deleted by hand stay deleted. Personal pages
  follow their surviving neighbours or move to the end if their neighbour leaves.
- **Sources.** Mark successes processed unless a newer scan supersedes them.
  Record failure reasons for **Process** retries. Expand a filename in Sources
  for `ProcessedInfo` on its row, including units, rejected quotes and reasons,
  maths retained as images, OCR pages and skipped textbook pages.
- **Result.** A typical summary reads `3 processed, 1 failed · Week 5 Lesson: 2 new, 4 updated · calendar: 3 added`.
  Use **Render weeks …** for weeks deferred when a batch fills up. The bridge aims to pack
  1.8 MB of pages per batch. For a large single week the Worker accepts up to 3.2 MB in a single
  `result.json`, including the structured source references and exercises. Pictures travel separately.
  Older runs could leave out a week's pictures to fit that limit. Select the week's files
  and choose **Reprocess** to rebuild it with pictures sent separately.

**Source notes** describe the pages a writer saw for one part of one topic. A definition
or table it couldn't find may appear elsewhere in the finished Lesson. Check the Lesson
before adding files. An answer the AI worked out itself may need checking against the
lecturer's key. **View notes** shows the details. File failures stay visible separately.

**Weekly notebooks** keep their original document IDs. For example, `w01/reference`
appears as the Week 1 Lesson, even when its saved title still says Reference.
On the Mac, use the trash button beside either notebook. In the browser, use
**Pages**, choose the notebook and select **Delete published notebook**.
The original files, other notebooks and run history stay in place. Publishing
the week again can create a new notebook.

**The semantic tree.** `bridge/page-tree.ts` and `bridge/pages.ts` distinguish
quoted material, generated claims, solution sources, figures and folds. The same
tree supplies HTML, text for the AI and per-concept metadata (`html.semantic`).
The bundle, retrieval and card collectors can use that metadata instead of
guessing structure from HTML. File imports and older pages can lack it.

**Annotated refresh** (`src/lib/course-refresh.ts`) previews added, updated,
orphaned and removed pages, ink destinations and affected flashcards without
writing until **Apply**. For revised PDFs, `src/lib/pdf-migration.ts` matches
annotations page by page and holds uncertain matches in the placement tray.

![Matched concepts keep their section ids. Removed sections with ink, text boxes, pictures or blocks go to the orphan tray. Empty sections are soft-deleted.](figures/section-refresh.svg)

## Live workspace

On the Mac, open the course's **Sources**. The SwiftUI workspace keeps model output
above a resizable original and page preview. **Auto** follows citations. **Compare**
shows the published version alongside the new one. **Run details** opens by itself while a run is
active or has something to report. In a short window it stays closed, so the page and original keep
the room, unless there is a warning to read. It shows the current step's title and state with the run's
buttons. The model's raw text stays folded until you press **Output**. **Run log** lists calls in sequence, each
with its title and state. A step's id, phase and raw status are in its details.
**Direct** changes instructions and the current call and token limits. Use **Create page** for a
new brief, **Actions** for section edits and **Preview changes** to check the impact before
applying a proposal. **Topics**, in **Study**, includes study priorities, exports and the orphan tray.
**Study** offers diagnostics, practice, exam setup, printable workbooks, reference sheets
and offline notebook PDF downloads. **Settings** controls future runs, publication and daily scheduling.
The gear beside the tabs opens the course settings. The **⋯** in **AI activity** opens the inspector and the run log.
Return to **Sources** to scan the course folder or process the selection.
Open a larger preview by clicking a file name.

The native screens send data requests through the background course job service
(`src/lib/mac-sources.ts`). No Sources route or web sheet is mounted. A separate
local WebKit reader draws the same sanitized notebook column with bundled styles and
math fonts. Activities open in their own ephemeral reader without app handlers.

In the browser, open the course's **Sources**. **Pages** shows the notebook list.
Choose **Follow generation** to see
the latest draft or select an Overview or Lesson to stay on it. The top pane shows the
model activity exposed by the provider. Below, the original file sits beside the rendered
page. Group pages by week, concept, source, run order or items needing attention.
**Compare published** puts the current notebook content alongside the selected version.
Select a quote to open its file, PDF page or recording time when known. Picking a file
pins it and scrolls to its first use on the page. Choose **Follow citations** to unpin it.

**Inspector** shows the step cards, prompts, text inputs, binary file sizes and structured
results that fit in the run history. Token counts reflect only calls with provider usage.
The **Plan** tab shows the call sequence. Its defaults apply to future jobs started in this
Mac or browser profile. For multiple weeks, AI planning adds a call to order the available weeks
using study evidence. The planner's reasoning stays in the run history. Only instructions you
entered reach the writer as feedback. Planning skips the plain first pass. A bad plan
falls back to deadline order. The planner can request additional exercises that
connect topics on an interactive page for the week. Each new activity set on
a Lesson section adds a writing call and a review call. Overview and Lesson keep their citation checks. Use the **Check claims** exception to choose a separate reviewer. The call
limit counts top-level model invocations per job, including fallback attempts. Reaching
it waits for an increase in **Controls**. Zero removes the limit. A follow-up job has its
own allowance.

Use **Controls** to prioritize or skip a queued week, direct the remaining writing, retry
a flagged week or rewrite a concept. Overview and Lesson share their writing calls.
Pause takes effect at a call or week boundary. The existing Sources chat accepts
`/pause`, `/resume`, `/next 5`, `/skip 5`, `/direct instructions` and `/repair 5`.
Use `/create 5 build a quiz about partitions` from Sources chat or enter the brief under
**Controls → Create custom page**. Workspace chat also accepts `/rewrite instructions`
for the selected section of a published notebook. Web chat can
offer a suggested command to run. Sending a command directly executes it.

On the iPhone, a job in Jobs opens **Preview study pages**. It can approve, hold or
reject a checked page during the run. The read-only draft uses an isolated web view
without scripts. Study and ink
belong in the synced notebook. The Mac and browser use the same sanitized HTML column
as the notebook, scaled to fit. Drafts can change or disappear during checking.

### Custom pages and independent revisions

For a page you made yourself, select **Controls → Rewrite section** in **Browse
published notebooks**, even after run history expires. On a Lesson or Overview the button is
**Revise section**, which revises the saved lesson (“Revise, or rewrite from scratch”). Each job uses
cached evidence, including for surveys and reviews. Jobs run serially per course and in parallel across courses.
The submitting profile stores checked results by job ID in IndexedDB until
**Review changes**. Applying a revision changes only its target and preserves
the section ID, order, solution and ink.

The studio accepts up to 24 sections with source IDs from the provided evidence.
The writer can add an HTML, CSS and JavaScript activity to each section. The bridge
escapes printed prose, inserts quotations from source units, asks a reviewer to check
claims and logic, and checks inline script syntax without executing it.
The reviewer sees any syntax errors or unsupported elements such as forms
and can replace the activity. The same checks run on the replacement. Unresolved
issues appear as warnings. The student explicitly opens each activity. On the web
and Mac use **Open activity**. On iPad choose **Study activities** on the course.
The synced section stores both the printed notes and the self-contained activity.
The web viewer uses a scripts-only sandbox. The iPad uses an isolated ephemeral
web view with external navigation disabled. Activities must work without network
requests or external libraries. Closing a studio activity resets its working state.

### Code practice from a Lesson

With **Notebooks** and **Activities** enabled, the AI decides whether a Lesson calls for running or debugging code.
For example, learning to filter a log can call for a short exercise. Reading an example
of how a log works can stay in the Lesson. This choice also works for a single week.
In **AI activity**, look for the reason in the writing step and the separate check of the tests.
For an older Lesson, run **Activities** alone to get a fresh assessment.
`bridge/lesson-activities.ts` gives the AI excerpts from across the week.
It checks each proposed exercise separately. The proposal lists all the
sections with checked exercises and records their versions. A change to any
of those sections invalidates the proposal. Publishing only updates their
activities. If no new exercises would help, the run explains why and leaves
the Lesson alone. This also works alongside **Overview** for saved Lessons.

The writer and reviewer of an interactive exercise get the same cited
material, including pictures of slides with no usable text. A missing
source can hold back that exercise while the rest of the Lesson proceeds.
If a programming week has no activity, the bridge can choose a cited example
in a supported language for a practice set. `bridge/code-practice.ts` asks for
private reference answers and an ordering for each shuffled exercise. A disposable
worker in `bridge/practice-check.mjs` runs them against the player's tests before
publication, including when reusing a cached set. A reviewer sees runtime errors
and can replace the set. When a rejected set comes with a proposed replacement,
the bridge tests the replacement and asks once for a fresh verdict. A set needs
both explicit approval and passing tests. The reference
answers and order stay on the Mac. Interactive exercises go through the same offline checks as a
custom page. Regular notebook runs can reuse approved activities for unchanged
inputs. If a replacement fails review, the previous activity stays on the
retained section and the other exercises can still publish. The bridge never
runs a submission or a course file.

Open **Code practice** on the course. A first exercise can ask you to predict output,
edit a line, put lines in order and finally write the code yourself. **Run** tries the
example. **Check answer** runs every case and shows the expected and actual results.
New sets show the checked step titles. Each group of three predictions
in a week's generation uses all three answer positions. Saved answers
still refer to the original choices. Choose **Next question**, pick any
step from the list or turn on **Auto-next**.

The player in `src/code-practice/player.html` runs each submission in a fresh [[sandbox]]
on the device with a three-second limit. Python uses [[micropython]]. The MATLAB subset
supports real vectors and small matrices, including literals, dotted operations,
products, transpose, row reduction and solving square nonsingular systems.
Exercises can compare `plus` with `+`, use `all` and `any` on logical
arrays and compare whole arrays with `isequal`.
An integer range can specify a step, as in `1:3:10`. In an index, `end`
can refer to the last entry, row or column, as in `A(2:end, end)`.
The shell subset runs text pipelines against a supplied
`app.log`. Both use small local interpreters in `src/code-practice/runner.js`.
The player sends only progress to the app. Drafts and completed steps sync in the
concept's [[study record|study-record]]. Changing the questions starts a new attempt.

![Two jobs in one course run sequentially but each pending revision keeps its own job id. Applying one leaves the other available for review.](figures/revision-jobs.svg)

### Publication, storage and scheduling

The bridge snapshots complete blocks from streaming JSON or a growing file,
then writing batches and the checked page. Only complete responses enter
verification and the writing cache. Drafts cannot create notebooks.

- **Workspace.** The current claim writes to `/api/bridge/jobs/:id/workspace`.
  Signed-in clients read changes since a revision and send controls via
  `/api/jobs/:id/workspace`.
- **Retention.** The Worker keeps the latest value per key. Each write checks
  the resulting **total** UTF-8 bytes for the job. The cap is 10,000,000 for
  `call/` writes, 16,000,000 for ordinary artifacts, 16,200,000 for `recovery`
  and 16,300,000 for `control`. A rejected write can leave a gap in history.
  History includes text inputs and binary sizes. Cleanup prunes completed
  workspaces after 30 days.
- **Pictures.** `pipeline_pictures` holds a run's pictures by name, at most 160 million characters a
  run, for the same 30 days.
- **Publication.** Under the job lock, the submitting client creates and syncs
  notebooks from checked snapshots. Older bridges fall back to final results.
  If the client closes, work and previews continue but publication and
  follow-ups wait.
- **Review.** Existing notebooks require refresh review. Holding requests
  review and rejecting excludes the revision from final results. Both preserve
  existing notebooks. Restore a checked version from run history. Impact covers
  the selected page revision. Replacing text creates a student-authored section
  without generated citations, formatting or answer.

Set a daily time under **Settings** in the Mac workspace or **Plan** in the browser. The app writes the local times,
last scan dates, process ID and a pending flag to its Application Support folder.
The production bridge checks once a minute and can reopen the installed app parked
in the background when a scan is due or work remains with a schedule enabled.
This uses the same signed-in profile for scans, publication, review and follow-up jobs.
The bridge must be running, with the Mac awake and signed in. A missed time catches
up on wake that day. After a complete scan a course with approved concepts processes
pending files. Clear all daily times to stop background launches. Browser schedules
belong to that browser profile and catch up when reopened. Browsers cannot register
a native launch or give the Mac app access to their local job state.

## Watching a run

**Sources → Study pages** (`src/components/sources/PipelineRun.tsx`) groups
live calls by stage, from concept proposals and textbook mapping through maths,
passages, clips, writing, summaries and source checks. Each group shows counts,
duration and a time breakdown. Active or failed stages expand automatically.
Collapsed stages retain the latest line of thinking.

Each step shows model, effort, state and time. Expand for up to four tabs.

| Tab | What it shows |
| --- | --- |
| **Kept** | What code made of the output: units kept and every dropped quote with its reason; citations dropped; claims the check rejected, each with the check's reason; which maths readings agreed; which tidy-ups were accepted |
| **It wrote** | The counts in the model's JSON, then the JSON itself (its start, when long), or why it failed |
| **Thinking** | Its thinking and text as they stream, keeping to the end unless you scroll up |
| **Given** | The files it was given, with their sizes |

Helper cards include Stop controls. **How the AI worked on recent runs**
opens all steps from the last six course runs.

Each unattended step has 20 minutes. It can flag missing inputs or conflicting
instructions in `out/problems.md`. Even if output succeeds, each line appears
in progress as *<step>: problem reported: …*.

![The bridge updates step cards. A job hint triggers a read using the last server timestamp. Workspace revisions are separate.](figures/step-updates.svg)

- **Record.** `StepLog` (`bridge/steps.ts`) creates a card per call (`a1`,
  `a2`, …), streams thinking and text at most once per 0.7 s in batches of
  up to 12 cards, then records the output. Prefix helper ids with the parent
  step id (`a12t1`). `deps.outcome(label, markdown)` attaches retained results
  by label. Use unique labels per run, such as `Week 5: write C5.1, C5.2`
  and `Read the maths again, to compare: L09.pdf, pages 3, 4`.
- **Store.** `POST /api/bridge/jobs/:id/steps` writes to `job_subtasks`
  alongside chat helper cards. On reclaim, the Worker marks interrupted calls as cancelled
  and the bridge continues numbering after the last saved step. Finished runs retain steps
  for 30 days.
- **Refresh.** For non-chat updates, claims, progress lines and cancellations,
  `jobHint` in `worker/src/api/jobs.ts` sends `{t: "job", jobId}` over the
  sync socket. Chat uses `{t: "chat"}`. `PipelineRun.tsx` coalesces hints for
  120 ms and reads `GET /api/jobs/:id/steps?since=` using the previous response's
  `at` (server milliseconds). A full 400-row response backs up one millisecond
  to include tied timestamps. Live polling runs every 8 s with a socket or 1 s
  without, five times slower in a hidden tab. Job hints also wake
  `src/lib/course-jobs.ts` to apply completed runs.
- **Progress.** At each source or week start, the pipeline emits `(i/n) …`.
  `runFraction` reads the latest line for the Library count and stage bar,
  which estimates remaining time from progress so far. Older Workers receive
  only progress lines, normally folded beneath steps.

## The HTML page format

The pipeline's pages are plain HTML files, which you can also write by hand and import
(`src/lib/html-page.ts`; try `public/samples/cs1231s-week05.html`):

```html
<!doctype html>
<html>
<head>
  <title>CS1231S · Week 5 Lesson</title>               <!-- the notebook's name -->
  <meta name="padsync-doc" content="cs1231s/w05/reference">
  <meta name="padsync-width" content="0.5">            <!-- the page's share of the width, 0.3–0.8 -->
  <style>/* any CSS */</style>
</head>
<body>
  <section data-concept="C5.1" data-title="Equivalence relations">
    <h2>Equivalence relations</h2>
    <p>Let <span data-math>R \subseteq A \times A</span> …</p>
    <div data-math="display">\forall x \in A,\; xRx</div>
    <blockquote data-source="ps-…">a quote from a course file</blockquote>
  </section>
  <section data-concept="C5.2">…</section>
</body>
</html>
```

| Part | Meaning |
| --- | --- |
| `<section data-concept>` | Each top-level section becomes one padSync page, printed on the left with the pad on the right. The concept id is **stable**: never reuse or renumber ids. A page without any becomes one section. |
| `data-title` | The page's title in padSync (else its first heading). |
| `data-math` | [[LaTeX|latex]] rendered with [[KaTeX|katex]]: inline on a `span`, display on a `div` or with `data-math="display"`. `\( … \)` and `\[ … \]` work too; `$` doesn't (it's too common in prose). |
| `data-source` | Marks material from a course source, so removing the source removes it. |
| `data-frame` | Scaffolding (headings, labels) that doesn't count as content when deciding whether a page is empty. |
| `meta padsync-doc` | The page's identity: a re-rendered page with the same id updates the same notebook. |
| `meta padsync-width` | How much of the width the page takes (default 0.5). |

Rules for what a page may contain:

- Sanitised HTML, inline SVG and MathML. Images can use `https:` or an inline
  image data URL. Remote images may need a connection. Relative paths are dropped.
- **No scripts.** The page is rendered inline, not in a frame, so the lasso's *Copy image*, exports
  and the iPad renderer capture it like any other content. Scripts, frames, forms, event handlers and
  `javascript:` links are removed by [[DOMPurify|dompurify]] on import and again on every render. Fold-out
  `<details>` and links to a problem's sheet do respond to taps. A fold-out opens **in** the page under its
  line, and the page and its handwriting move down to make room (`src/lib/page-opening.ts`;
  `src/components/page-lines.ts` in the browser). One that starts open is part of the page. The study
  blocks' Show chips (answers, reasons, definitions, recall) open a card over the page instead
  (`StudyBlocks.tsx`).
- **CSS is scoped** to the page column with [[CSS scoping|scope-css]] (`@scope (.html-page)`), so a page can't
  restyle padSync. `html`, `body` and `:root` selectors mean the page column; `@import` is dropped;
  `url()` takes only `data:` and `https:`. padSync's own defaults have zero specificity, so the
  page's rules always win. Pages are light-themed, like paper.

## Priority

![With other factors equal, urgency rises from one third two weeks before a quiz to one half one week before and one on the day.](figures/urgency.svg)

**By priority** sorts the concept tree using `importance × urgency × (1 − mastery)`
in `src/lib/priority.ts`.

- **Importance** sums each concept and its descendants. Divide each signal by
  its course maximum. Weight marks plus twice the past-paper question count
  at 35%, problems at 25%, lecture time at 25% and passages plus figures at 15%.
  Renormalise over nonempty signals. With none, use 0.5.
- **Urgency** is `1 / (1 + days / 7)` for the earliest exam or quiz from today
  onward, strictly after the teaching start when known. Ignore deadlines. Use
  0.1 if none qualifies.
- **Mastery** combines 60% [[FSRS|fsrs]] recall (unanswered cards score zero)
  and 40% dialogue evidence (student and AI satisfaction, review and open-gap
  penalties). `blendMastery` uses either score alone if the other is missing.
  If both are missing, priority uses zero mastery.

Among positive scores, label the top quarter **High** and the next third
**Medium**. Ranking changes only order and labels. All concepts remain visible.

## Calendar, Canvas and Panopto

- **Google Calendar** (`bridge/calendar.ts`): dated events found in admin files (lectures, tutorials,
  deadlines, quizzes, exams) go to your main calendar. padSync only ever touches events it made, each
  tagged with private properties (`padsyncCourse`, `padsyncKey`). An event's key (`L08`, `midterm`)
  is the same in every file, so an announcement that moves the midterm moves the event; an event no
  longer in any file is deleted; a run that found no events changes nothing. Setup: create a Google
  Cloud OAuth client of type *Desktop app* with the Calendar API, add its id and secret to
  `bridge.json` under `calendar`, then run `node bridge/padsync-bridge.ts calendar` to sign in.
- **Canvas** (`bridge/canvas.ts`): with a course linked, Update sources first downloads its Canvas
  files into `<course>/Canvas/<folder>/` and each announcement as Markdown (classed as admin, so dates
  reach the calendar). Download only; your own file at the same path is never overwritten; files
  over 300 MiB are skipped. Setup:
  `pbpaste | node bridge/padsync-bridge.ts canvas --base https://canvas.nus.edu.sg --course CS1231S=12345`
  with a token from Canvas → Account → Settings.
- **Panopto** (`bridge/panopto.ts`): downloads a linked course's recordings into
  `<course>/Recordings/` with [[yt-dlp]], signed in with your browser's Panopto cookies. A recording
  already downloaded is never fetched again; half-finished downloads are left out of scans. Setup:
  `node bridge/padsync-bridge.ts panopto --course CS1231S='<folder URL>' --browser chrome`, and
  `brew install yt-dlp ffmpeg`.

`node bridge/padsync-bridge.ts doctor CS1231S` checks, one line each, everything the pipeline needs on
this Mac (padSync, Claude, uv and the PDF and OCR packages, ffmpeg, the speech model, the course folder
and syllabus, Canvas, Panopto, the calendar, Lectern) with how to fix each. It changes nothing.

## Checking quality

`scripts/pipeline-eval.ts` runs the pipeline on a real course folder without padSync, with its own
tree, state and caches, and writes the week's pages as HTML:

```bash
node scripts/pipeline-eval.ts MA1521 concepts --out ~/padsync-eval/ma1521
node scripts/pipeline-eval.ts MA1521 process --only 'Week 05|lec_week05' --out ~/padsync-eval/ma1521
node scripts/pipeline-eval.ts MA1521 pages --weeks 5 --out ~/padsync-eval/ma1521
```

The evaluation records provider usage by phase. After reviewing the actual pages,
save the correctly covered concept IDs for that run as a JSON array. Run
`node scripts/pipeline-eval.ts score metrics.json reviewed-ids.json` to get total
tokens per reviewed concept. It also accepts a bridge `result.json`. Review the same
target concepts on both runs. The score counts cached input and output once and
returns no ratio when usage is incomplete or the reviewed list is empty.

With Codex, each call runs as it does in the bridge: one direct request where the phase allows it,
and file tools only after a reply that can't be read. `--maxCalls` with `--maxTokens` stops new
calls once either is reached. Cached input counts toward the limit. `refused` in the result lists
the calls that were stopped. A Lesson with any of those is unfinished, so don't compare it.
`--noActivities` leaves out interactive exercises, which need two more calls each.

It writes in Source-faithful unless you pass `--teaching balanced` or `--teaching learning`. To try a
change to the writer's prompt, `--writerHint "…"` adds a line to it, and `--without worked-example`
takes out the app's rule on examples. The nightly learning audit (`.claude/skills/learning-eval`)
changes one such thing at a time and compares the two versions of a Lesson, both written in Balanced,
the app's default, from the same five pages.

Render the same weeks before and after a change and compare them side by side. Each run also
writes `metrics.json` (`bridge/report.ts`): the share of concepts with each part of their coverage,
the share of quotes dropped and of claims rejected, sentences left out for citing nothing, reading
time against the 5–8 minute target, and every model call with its time. Every model call prints as
it runs, with what code kept of it.

```bash
node scripts/pipeline-eval.ts compare ~/padsync-eval/before ~/padsync-eval/after
```

`compare` prints each metric's change (`+` better, `−` worse) and the concepts that got worse: a part
of their coverage lost, no longer written, more claims rejected, or reading time leaving the target.
It exits 1 when anything got worse. With `--weights <file>` (a course's exported *Pages to improve*
signal) the concepts students struggled with most are listed first.

Two more checks need a person's judgement first:

- **The rubric judge** (`bridge/judge.ts`): `pipeline-eval judge <dir>` scores each concept's
  Lesson section 0–2 on accuracy, maths, grounding, nuance, coherence and pitch, with a reason,
  using the other model family from the one that wrote it (`--agent` overrides). `compare` adds its
  means and the concepts that scored lower. Before trusting it, `pipeline-eval calibrate <dir>
  person.json` compares it with a person's scores: at least 20, 85% within one point, and every 0
  the person gave caught.
- **The concept tree** (`bridge/tree-eval.ts`): `pipeline-eval <COURSE> tree-eval --runs 3
  --reference tests/fixtures/trees/<COURSE>.json` proposes the tree three times from nothing and
  reports recall and precision against a person's tree (labels matched by their words; the ones
  that didn't match are listed to check by hand), weeks right, shape, and how much the proposals
  agree. The bar is 85% recall and 80% agreement.

`--stream` prints every model call's thinking and text as they arrive.

## Pages to improve

![Revise sends what was hard with the saved section. Only the blocks that need it change, and Undo revision goes back to the section before.](figures/rewrite-note.svg)

**Study pages → Pages to improve** (`src/lib/struggle.ts`) counts each
dialogue gap once, adds one for each open gap and one for each misconception.
With at least three cards, add `10 × max(0, 0.6 − mean recall)`. Round the
score to one decimal place.

**Revise** sends the gap wording as a revision (“Revise, or rewrite from scratch”) of that topic's
section. The course keeps the note with the job's id, so later jobs don't send it again. **Undo
revision** goes back to the section before it, unless a later change was made on top. A note saved
before revisions existed is still sent with every page job until you undo it. **Export for
evaluation** supplies only scores, concept ids and numbers for `pipeline-eval compare --weights`.

## Diagnosing a missing page

| Symptom | What to inspect |
| --- | --- |
| A new file appears in Finder only | Scan the configured course root. Check its path, extension and whether it is a hidden file or link. |
| Scanned but still pending | Check lecture group, week, selected ranges, approval, duplicate, reserve and hold decisions. A partial reading can leave a file pending. |
| The writer cannot use an answer | Inspect the original question, pairing warnings, selected writing mode and pending handwriting decisions. A practice derivation cannot replace a supplied grading key. |
| Preview visible but no notebook | Check the page state, review controls and submitting client. Drafts are provisional. Check that the client has applied the result and synced. |
| A rerun seems to ignore a new setting | Confirm which profile owns the job. Distinguish editing future defaults, rerouting an active job, rebuilding from saved evidence and explicitly reprocessing originals. |

Use `tests/bridge-pipeline.test.ts` for bridge examples and
`scripts/two-device/pipeline-workspace.mjs` for publication across clients.
Evaluation runs that still need a person or a live model are listed in
`docs/owner-checks.md`.
