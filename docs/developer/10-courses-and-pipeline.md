# Courses and the pipeline

A **course** links a library folder to original files on the Mac. The approved
syllabus assigns stable topic ids. The pipeline normally writes a weekly
**Overview** before the lecture and a **Reference** afterwards. Custom pages
and interactive activities are separate outputs.

## Follow one update

1. Scan the folder and select the Week 5 tutorial and answer sheet. Verify
   the week and page ranges against the approved syllabus.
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
| Assign weeks | `assign` checks samples against approved topics in `bridge/week-assignment.ts`. It can split a PDF across weeks. |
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
| Reference writing | Balanced | Uses scoped originals and targeted checks. Learning-first encourages additional examples. Source-faithful adds dedicated transcription and full claim review. |
| Handwritten answers | Complete working with Balanced verification | Controls recovery of supplied working in Source-faithful mode. This is independent of Balanced reference writing. |
| Model roles | Role defaults in automated workflows | Routes planning, reading, maths, writing and verification. The model actually used depends on the enabled logins, fallbacks and live overrides. |

See `src/lib/source-plan.ts`, `src/lib/course-processing.ts` and
`bridge/course-workflow.ts` for the defaults. To reproduce a run, record its scope,
settings, selected inputs and model choices together.

## Making a course

![The course code connects a synced library folder to a directory on the Mac. The course folder stores topics and weeks while the Mac holds originals.](figures/course-roots.svg)

In the native Mac app, open **Sources** and choose **New course**. **Import files** copies files
into the default course folder. To replace an existing file, open the folder in Finder and replace
it there. Choose **Scan folder** on the Sources page. Select a preset, model and effort, then
propose concepts from the syllabus and approve the topics. Use the checkboxes beside pending
files to adjust the estimate, then choose **Update pages**. The board lists weekly notebooks
and files that need attention. When new lectures arrive, repeat the scan and processing steps.

In the browser, open a library folder, choose **Sources** under its name, then **Make it a course**.
The course code names its folder on the Mac.

```
~/padSync/Courses/CS1231S/          ("sources": { "root": "…" } in bridge.json moves it)
  Admin/Syllabus.pdf
  Week 5/L09 notes.pdf
  Recordings/L09.mp4
  Tutorials/T5.pdf
```

Notebooks inside the library folder (or any folder within it) are the course's notebooks. The
course's data (its [[concept tree|concept-tree]], weeks, assessments and statistics) is stored on the folder
entity, so every device has it.

## Course jobs run on their own

![The bridge writes a draft from selected originals. Once checks pass, the submitting client can publish a notebook from the workspace. The iPad receives the pages through sync.](figures/publication.svg)

The bridge and client have different responsibilities. The bridge owns the
running commands, local evidence and checkpoints. The Worker holds the job,
step log and [[workspace]]. The client that submitted the run remembers the job
and publishes results. Closing Sources leaves the app's collector running.
Closing the client entirely can delay publication until it returns.

The web collector uses [[localStorage|localstorage]] to remember jobs. Where
supported, [[Web Locks|web-locks]] coordinates tabs in the same profile. A
receipt guards against applying the same result twice. A separate browser or
device can see a preview without owning the job.

On the Mac, the bridge runs course jobs alongside chats, several courses side by side, and one
course's jobs strictly one after another (they share its folder).

## Sources: what files the course has

**Update sources** sends a `sources` job. The bridge (if linked) first downloads new files from
Canvas and recordings from Panopto, then scans the course folder and returns, for each file, its
path, size, modification time, [[SHA-256|sha256]] fingerprint and class. The scan returns metadata. Any automatic week assignment runs as a separate job. Hidden files and links are skipped; at most 1,000 files per course.

The submitting device compares the scan with the course's `source` rows:

| Found in the scan | Becomes |
| --- | --- |
| A path not seen before | a new source, **New** |
| The same path, the same fingerprint | unchanged |
| The same path, new content | **Changed** if it had been processed, else still **New** |
| A missing file's fingerprint at a new path | the same source, moved (it keeps its history) |
| A known path that's missing | **Gone**, kept until you remove it |
| Processed content back after being gone | **Processed** again |

**Classes** come from the file's extension and folder names: *video* (`.mp4`, `.mov`, `.m4a`…),
*admin* (syllabus, schedule, rubric…), *problem* (tutorial, lab, assignment, past year, exam, quiz…),
*interactive* (`.ipynb`, `.py`, `.java`…) and *readable* (everything else). Admin files are read
for dates and the concept tree; problem files for problems and solutions.

### The Sources page

The course files and the live pipeline share one screen. Select a file on the left to pin
it beside the study page. The checkboxes control which files to process independently of
the open preview. On the Mac, use **Processing & estimate** in the sidebar to change
the preset, login and model. In the browser, use **Study pages** for setup and processing.
The panel also has the inspector, run controls, plan, chat and orphan tray.

The native Mac reads available originals from disk. Its SwiftUI views use PDFKit,
AVKit and a local document reader. The browser uses the bridge's file server with
a lecture ticket. It can display PDFs, Markdown with maths and course links,
images, video and audio. `src/lib/pandoc-blocks.ts` handles converted tables and
layouts. The Sources chat can include the file list and context from the open
file, including nearby PDF pages. Check that selection before asking a question.

### Provenance and removing a source

![Removing source A leaves B on a mixed page. A page with only A moves to the orphan tray with its ink. The file remains on the Mac.](figures/remove-source.svg)

Whatever is made from a source records it ([[provenance]]): a page lists the source in
`data.sources`, and every element of a generated page taken from a source carries
`data-source="<source id>"`. **Remove…** first shows the trace: each page that uses the source and
how much. Removing takes those pieces out of the pages. A page left with nothing (it held only that
source's material, and has no other content) becomes an **[[orphan]]**: hidden from its notebook on
every device, but kept with its ink in the course's orphan tray, where **Put back** returns it. The
file on the Mac stays; the next scan finds it again unless you move it out.

## Step 1: the concept tree

**Propose concepts from the syllabus** sends a `pipeline` job (step `concepts`). The Mac reads the
admin files in full and the first pages of everything else, and the AI drafts a tree of
**[[concept]]s** with ids such as `C5`, `C5.1` and `C5.1.2` (at most four levels), each with the week
it is first taught. When sub-agents are allowed, one from another model family independently lists
the course's objectives, definitions and weeks, and the lead reconciles the two drafts.

You untick what you don't want and **Approve**, or say what to change and **Ask again**. Once
approved, **a concept's id never changes**: pages, ink, flashcards and study records are filed under
it, and a regenerated page finds its old page again by it. **Look for new concepts** later only adds;
approved concepts are kept as they are.

## Step 2: processing the files

A processing job sends the approved tree, source metadata and choices for this
run. See `PipelineRequest` in `bridge/pipeline.ts`. The client estimates the
work from these inputs before the bridge sees its local cache. Estimates are
ranges. A held file, reuse, retry or missing usage report can change the result.

### Choosing weeks and checking files

On the Mac choose **Sources → Inspect sources**. In the browser use **Study pages → Inspect
sources**. Select **Only Week 1** to read that week's files. **Through Week 3** also collects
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
approval. Their files wait until the week has at least one approved topic. To use a shared source, assign it a week and optionally choose a chapter.

Once you approve the syllabus topics, **Assign weeks with AI** matches pending, unassigned
files. Tick files to narrow this pass. **Auto-assign after scans** is off by default. Turn it
on to match new material after each complete folder scan, including scheduled scans.
The first scan also covers previously unmatched files. A scheduled update waits for matching
and then checks the selected weeks again. A manual scan never starts a page update.

Matching compares short text samples across the full approved syllabus, independently
of the week limit on page updates. The Mac uses saved transcripts only. It skips admin
files, held files and whole books in book folders unless you explicitly select pages
or enter **all** and the preset permits whole books. It uses local extraction and OCR,
without starting maths or speech transcription. For a chapter, the model sees only samples
from the selected pages. `bridge/week-assignment.ts` groups identical content and ranges,
sends up to 12 samples of at most 1,440 characters each per call and checks each high-confidence
match against a quoted excerpt and an approved topic. The topic determines the week.
Model calls use the course settings and count toward this job's usage limits.

![A Week 5 update reads eligible Week 5 pages. Matching can still see other weeks and unassigned files remain outside the limited update.](figures/week-scope.svg)

Check **AI assigned** for the topic and PDF page, or **Unassigned** for uncertain files.
Use the week menu to override a match or **Leave unassigned** to prevent automatic matching.
Limited updates skip unassigned files. **All weeks** can include files without a week.
An uncertain AI match waits for review by default. Scans reuse even
uncertain decisions on this device until the content, selected pages or approved syllabus
change. **Assign weeks with AI** can retry uncertain files.

**Reference only** and **Hold** keep the original available and leave it out of new readings.
**Wait for replacement** waits for the next changed fingerprint. Replace the original in
Finder, then scan again. A replacement with a previous page selection waits for review.

The job owner in `src/lib/course-jobs.ts` applies `src/lib/source-plan.ts` before submitting.
The bridge checks the assignments again before opening pending files, extracting text,
transcribing maths or speech and retrying failures. Only the chosen weeks supply reading
topics and receive drafts, writing and follow-up jobs. Previously checked evidence stays
available for those topics. **Write next** changes the writing order during a run. Set
the week limit before starting. Folder scans still discover the full course and a separate
syllabus proposal can look at file headings across weeks.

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

In **Processing & estimate** on the Mac or **Study pages** in the browser, open
**Customize** for the current preset. Three optional checks control the next update
and scheduled updates. They start off. Each course and preset remembers its own choices
on this device.

- **Leave out PDFs in Books, Textbooks, Readings and References folders** when updating
  lectures and tutorials first. This also covers short chapters, singular folder
  names and nested folders. The estimate shows the number excluded. The files stay
  available for a later update. Previously processed books can still supply citations.
- **Hold PDFs when at least half the pages needed OCR** to inspect scans before spending
  model calls on them. A good scan can also meet this threshold. Check the original,
  replace it with a searchable PDF or turn off the hold and select it again.
- **New maths pages per PDF** in Source-faithful mode counts selected pages that still need image transcription.
  A limit of 6 allows one initial batch per PDF. Zero holds any PDF needing a new reading.
  **No limit** removes the check. A page can still take up to three readings. Textbook
  mapping can use calls before this check. Use the separate job limits for total calls
  or tokens.

The Mac leaves the whole file pending when a check holds it. The run reports why and
continues with the other files. The estimate includes text for possible holds because
only the bridge knows the page contents and cache. Empty text files and PDFs with no
readable text after local OCR normally stop before a model call. In study modes you can turn off the damaged scan hold to give the writer original images. Standalone pictures can still be
indexed without text.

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

Small PDF tasks from the same week and reading pass may share a model call, up to
three files, six images or 18,000 characters of text. Separate slots and image names keep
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

Open **Strategy & model roles** in Sources on the Mac, or in **Study pages** in a
browser. Settings, approvals and reports stay on the device that starts the update,
per course. **Autonomous** is the initial setting. Saved strategies and explicit manual selections are preserved. **Manual** uses the processing preset. You can still
turn on separate models in Manual. **Assisted** asks for approval before reading.
**Autonomous** runs the plan immediately. Both use the following defaults.

| Task | Model | Effort |
| --- | --- | --- |
| Orchestrate, propose concepts, plan reading and check coverage | GPT-6.3 Astra | High |
| Match weeks, outline and extract | GPT-6.2 Sol | Low |
| Transcribe maths | GPT-6.3 Astra | Medium |
| Write pages, summaries and study notes | Opus 5.5 | High |
| Verify claims | Gemini 4 Neon | Low for simple claims, medium for maths, longer excerpts or multiple citations. An explicit effort wins. |

Choose a model, login, effort and optional fallback for each role. The bridge checks
the available models on each call. A missing role pauses the job for recovery if
there is no usable fallback. A live routing change supersedes the saved roles for
that job. While roles are active, preset model routing and additional agent delegation
are off. The preset still controls reading depth and whether to write commentary.
Optional escalation asks the orchestrator to retry an extraction once when every
proposed unit fails validation, or to break a tie between maths readings.

For Balanced and Learning-first, the bridge assigns a short file locally when every
selected page starts with the same distinctive syllabus heading and there is no
competing week in the samples. It leaves scans and ambiguous matches to the model.
**Assign weeks with AI** in either planning mode samples up to 100 characters from
each selected PDF page, up to 120 pages per file, in batches of three files. For
longer documents choose a chapter. The bridge only accepts a split if disjoint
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

## Reference writing and source reuse

![Source-faithful processing can recover a supplied grading key. A derived practice answer cannot become one.](figures/grading-key.svg)

Open **Inspect sources → Source quality and reuse → Reference writing** on the Mac
or in the browser. **Balanced** is the default when no mode is saved. The writer
reads original material and can derive answers. **Learning-first** also encourages
new examples. In both modes, questions are solved from their printed givens. A
missing key or a different expression on an answer sheet is reported as a gap.
Open an AI practice question to reveal the working. These answers never become
grading keys. Original images remain available in the Reference when they fit.

Balanced and Learning-first automatically send likely proofs and riskier
calculations for a second check. This check uses the question and working as
written. When the source is an image, it cannot catch a miscopied question by
itself. Compare the printed givens on the original if a result looks surprising.

**Source-faithful** enables separate maths transcription, handwriting controls and
independent review of all claims. Choose it to recover supplied grading keys.
Reprocess the relevant files after switching modes. A page rebuild alone uses
the evidence already on disk. Existing manual review decisions are separate.

In the two study modes the bridge indexes text locally (`bridge/source-library.ts`).
It can directly cite short, clean matches to the syllabus. For scans, formulas,
figures and question or solution sheets, the writer gets original images without
a preliminary maths reading or handwriting review. A short list of plausible topics
in one approved week can share an image. If the scope is wider, a reader can route
unmatched images from short text hints. Files with unresolved pages stay pending.
The bridge sends each original once per batch of up to twelve images and splits
longer sheets into further batches. The selected writer must accept images.
For long books without explicit ranges, a complete match for
every selected leaf topic can replace outline mapping. Balanced selects up to five
matching pages per topic, Learning-first up to three. Explicit ranges and the
whole-book override take priority. This lookup uses words and syllabus labels.
Synonyms and sparse headings can still need the outline reader.

The writer can request one follow-up with up to four lookups and two images.
It can search the current concept, expand a checked excerpt, inspect a figure
or crop, look for related problems, consult retained explanations and check a
supported equation. Only local evidence IDs resolve. The model cannot select
another path or page. Missing evidence appears in the run warnings.

**Keep plan capacity free** sets a reserve between model calls. The bridge uses
reported usage windows and known reset times, tries only configured alternatives
and otherwise waits for the reset. The default uses provider limits. Unreported
windows, stale readings and work already running can make the reserve approximate.
A login that cannot renew can be changed in recovery without repeating completed calls.

## Choosing a processing preset

![Saver skips the commentary pass. Moderate reads syllabus sections. High-performance reads the entire book in smaller chunks. All three check quotations.](figures/preset-choices.svg)

**Moderate** is the default. It reads syllabus-relevant sections of long textbooks, writes
explanations and summaries, and checks the claims against their sources. Drafts appear in the workspace.
Publishing plain source notebooks first is an optional preset override for weeks without ink. **Saver** keeps the cited passages and skips that writing pass,
including personal study notes. **High-performance** reads whole textbooks in smaller parts
(30,000 characters per call instead of 60,000) and waits for checked writing before showing
pages. A dense textbook can take many more calls. All three keep the quote checks.

The Mac panel and the browser each remember the selection and customizations per course locally.
Each preset follows the pipeline model until you choose its own model, account and effort.
Automatic follow-ups use the original job’s choices. Changing a preset does not start a job
or reprocess completed files. In the browser you can select specific files to reprocess.

When the bridge offers the model and effort, **Use recommendation** sets GPT-6.2 Sol at low
effort for Saver, Opus 5.5 at medium for Moderate, or GPT-6.3 Astra at high for
High-performance. Check the account beside the suggestion before applying it.

**Fallback models** saves an ordered list of logins, models and effort levels for each
course and preset on this device. New page updates keep the selection they started with.
Estimates use the primary model. On a usage limit the bridge retries the interrupted call
with the next enabled choice. Image calls skip Antigravity. With no eligible choice left,
even if the list is empty, the job waits for the earliest known reset or retries after
five minutes for an unknown reset. You can cancel while it waits. Completed model calls
are checkpointed on the Mac until delivery so the same bridge can resume a reclaimed job.

## Reading live progress

![Six attempts have finished, one is in progress and three are waiting. A failed attempt counts towards progress and is also reported separately.](figures/progress-count.svg)

The Mac sidebar and pipeline show the file or week in progress. **File 7 of 149** means
six attempts finished. Several files may be in progress. The percentage counts finished attempts.
Failures in this run are shown separately. The course file filters show the last applied
results until this run is applied. With **Auto** on, the original follows the file being
read by the active call and jumps to its PDF page. With an older bridge it uses unique filenames. Picking a file pins it.
**Follow live** releases pinned originals and page selections together.

During file processing, **Live extraction** shows the current batch and text returned by the model,
including draft maths transcriptions and passage titles. The preview labels original text separately
while waiting for the first result. It uses existing step data and makes no extra model calls.
Open **Week draft** to study checked excerpts from completed files while others are still
being read. These provisional overviews and references update without extra model calls.
They omit embedded pictures and cannot publish. **Follow live** returns to extraction.
When writing starts, the newest page draft replaces the extraction. The original then follows the
first citation, including its PDF page or recording time when available.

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

The bridge chooses a path per file and page. Local matches, original images,
cached units and model extraction can contribute to the same week. A short
document with a clear heading can reach the writer without a planning or
extraction call. The following stages describe what happens when needed.

1. **Check the fingerprint.** If the file changed after scanning, scan it again.
2. **Read the original.**
   - PDF, DOCX and PPTX through `bridge/extract.py` ([[pypdf]], run with [[uv]]). PowerPoint slides
     are read in presentation order. Text and code files are read as they are; notebooks cell by
     cell.
   - Scanned PDF pages are read by [[OCR|ocr]] (macOS's own Vision text recognition), and the result says
     how many pages were, since OCR can misread.
   - JPEG, PNG, WebP and still GIF files up to 50 megapixels are read as one page.
     The Mac corrects orientation, runs local OCR and can attach the image for visual
     verification. A drawing without readable text can be indexed as a figure.
   - Recordings are transcribed on the Mac with [[Parakeet|parakeet]], with sentence and word timings (about a
     minute per lecture hour once loaded).
   - **Source-faithful maths transcription** (`bridge/math-pages.ts`). A PDF's text layer flattens maths
     (21/41 comes out as `21 41`, 10² as `102`) and turns formulas in maths fonts into noise. A page
     that looks like that is rendered and transcribed to Markdown with LaTeX. A long,
     unambiguous transcription matching the ordered PDF text including punctuation needs
     one model reading. Scans, broken glyphs, stacked expressions and uncertain matches
     still need two independent readings. Disagreement on variables, functions, digits, signs or layout triggers
     a third. Without agreement the page appears as its original picture. The bridge
     caches checked text and remembers three-way disagreements for automatic retries.
     Explicit reprocessing retries those disputed pages.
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
4. **Verify extracted quotations** against the file (ignoring whitespace, curly quotes and
   hyphenation). A quote that isn't there, or names no concept from the tree, is dropped and counted.
   The page number (or a clip's time) recorded is where the quote was actually found, not what the AI
   claimed. A figure must be on a page that has one, with its caption on that page. A problem's
   **solution** must belong to that problem: it's looked for after the problem; a solution printed
   under a later question belongs to that question; two problems can't share one; and an answer key
   runs in the questions' order, so a swapped pair loses both. A problem whose solution fails these
   checks is kept without it, and the reason is listed. A solution that passes is extended to where
   the next question starts, so the AI only has to copy its opening lines.
   - **Answers in another file** (`bridge/pairs.ts`): files such as `tut05qns` and `tut05ans_post`,
     or `… qns` and `… solns`, in the same folder, are a pair. Each is processed on its own; when
     pages are written, a problem takes the solution from the answer file's copy of the same
     question only when the statements match uniquely in both directions. Labels
     such as Q01.9, Q01.10 and Q2(b) stay distinct. Conflicting numbers, functions,
     signs and operands block the transfer. An incomplete lead-in like “By the
     quotient rule,” is withheld. Check warnings and the original pages when
     solutions are missing. Rebuilding uses the saved extracts and applies these
     checks again before writing, rendering and grading.
5. **Prepare the pictures.** The bridge saves each figure cropped from its page (at most 900 px wide) and a key frame for
   each lecture clip (640 px wide), as small JPEGs embedded in the pages so they stay
   self-contained.
6. **Cache usable results.** The hidden `.padsync` folder holds units, text,
   figures and checked writing. File identity, selected pages and the relevant
   reading settings determine reuse. A move can preserve work. A changed syllabus,
   explicit reprocessing or a different range can require a fresh pass.

A processed recording is also added to Lectern (`~/Lectern/library/<CODE>/`), the lecture library the
Lecture tab plays: linked rather than copied, with the transcript as subtitles and one chapter per
concept clip. A recording Lectern already has (same length within two seconds) isn't added twice.

![A unique matching statement can supply a solution. A changed sign or two possible matches leaves the question without a transferred key.](figures/answer-match.svg)

## Handwritten solutions

In Source-faithful mode **Inspect sources → Handwriting verification** controls how the Mac reads an
annotated PDF with a paired question sheet. Choose a mode before processing.
Reprocess older pairs together once to create the review index. The feature
needs an image-capable reader. The ordinary text matching rules still govern
typed keys. A separate answer booklet without matching page numbers, an
unpaired scan or a missing checked question can still require the original PDF.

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

Open **Review handwriting** in Mac Materials or the iPad course folder, or
**Handwriting** on the web Sources screen. Compare the crop and question,
select a step to enlarge it, and choose the differing symbol or edit the maths.
A suggested sign on a corrected expression must pass the local check. Confirm
it against the original. Approve the solution or keep only the picture.
The Mac rechecks supported edited equations and the answer. A failed check
returns the solution to review. An unknown result means the local checker
could not verify the expression. On iPad,
turn on **Mark a detail** and circle a symbol with Pencil. On the web, drag a
rectangle. **Reread selection** requests a focused read with its surrounding
question and leaves the result for review. **Render reviewed weeks** on the
Mac or web applies saved decisions in the selected scope. Other questions and
weeks can proceed while the review is pending. Previously built pages update
when rendered and applied.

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

Every **week touched** (the weeks of every concept that new units serve, plus those a changed file's
old units served) is written from all the units in use (`bridge/compose.ts`). A unit is filed under
every concept it names.

The two pages follow a study method. The **Overview** is read *before* the lecture (Survey and
Question: get curious, know what to look for). The **Reference** is read *after* it (Read, Recite,
Review: one explanation per concept that blends every source's angle, then its problems). The
Overview lists concepts most important first, marking **High priority** ones, using the priorities
padSync sends with each page job.

Writing uses the selected mode. Balanced and Learning-first put up to seven
concepts in a batch under the existing evidence budget. A single fresh batch
can include the weekly summary. Larger updates, partial rewrites and a missing
summary use a separate summary call. The parts of a page follow.

1. **Per concept**, the AI gets the concept's sources (near-duplicates, such as two lecture groups'
   copies of a slide, folded together with "also in …") and its problems, and arranges them into
   blocks: a source **shown** as it is; its own short **sentences** joining them, each citing what it
   rests on; two or three sources **compared** where they differ (notation, rigour, angle);
   **pitfalls**; a **worked example**; then 1 or 2 **check yourself** questions and the problems,
   easiest first. For the Overview: a two-sentence **preview**, a **question to guess** before the
   lecture (answered in the Reference) and what to **watch for**.
2. **The week**: a summary, why it matters, and the week's one idea.
3. **Checks** match citations to the supplied material locally. Balanced and
   Learning-first also run supported symbolic checks on derivations. A detected
   mismatch removes the claim. An unknown result gives no assurance. Routine
   explanations and examples can pass without a second model.
   The writer can flag uncertainty. The bridge also looks for claims about grading,
   official answers and exam requirements. It sends these claims with their own
   evidence to the reviewer, including cited images where needed.

   In the same two modes, `bridge/reasoning-review.ts` looks for proof arguments,
   implicit and higher derivatives, case or domain changes and long chains of
   equalities. These rules can miss arguments or flag a routine one. The reviewer
   reworks the selected claims from the stated givens and checks individual
   steps, including proof hypotheses and exceptions. The bridge batches text
   separately from required image checks so a text-only reviewer can check
   the maths. A batch with reasoning requires an explicit verdict for every key.
   A failed check withholds that batch and leaves it eligible for retry. A rejected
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

Unanswered questions remain available in practice. In a flexible writing mode,
an ungraded question in lecture material can also anchor a labelled derivation. A matched solution
can support an explanation even when no separate lecture prose is available. A late
practice sheet can update the questions without rewriting stable paragraphs. When
passages change, the writer receives new excerpts and code retains blocks whose cited
sources are unchanged. Checked blocks are keyed by the complete evidence, including
the solution beyond the quoted excerpt, its location and the source file identity.

A week's concepts are written a few calls at a time (`sources.writers` in `bridge.json`, default 2,
at most 4); each batch's result is read back in order, so the pages are the same whichever finishes
first.

### Pages sooner

![In this example week 5 starts before minute eight and finishes at minute ten. Budget checks occur between weeks, so week 6 can wait for a follow-up.](figures/writing-budget.svg)

The starting order in `src/lib/urgency.ts` favours current and upcoming weeks.
Adaptive plans and live controls can change the order. After writing has begun,
the default eight-minute writing budget is checked between weeks. Later weeks can
render from cache or wait for a follow-up. The budget does not stop an active call.
The optional plain-first path can publish source material before commentary for
weeks without ink.

What a run leaves (weeks past its budget, plain pages to write, stale writing) is queued as the next
job the moment its result arrives (`chainedWeeks`, `src/lib/course-jobs.ts`), up to 20 jobs in a
row; the Study pages panel says it's a follow-up. Past that, **Render weeks …** is there as before.

**Lecture clips** in Balanced and Learning-first use local cleanup. When syllabus
headings match the transcript, the bridge selects up to three timestamped clips
per primary topic. If nothing matches, the passage reader selects clips.
In Source-faithful the model removes false starts and fillers and splits run-on speech
into sentences, and code accepts the tidy-up only if it deleted words and changed punctuation, never
added, changed or reordered a word, and kept every negation and number (`bridge/clips.ts`).
Otherwise only obvious fillers ("um", "the the") go. The words as spoken stay folded underneath.

What the pages contain:

| | **Reference** (`cs1231s/w05/reference`) | **Overview** (`cs1231s/w05/overview`) |
| --- | --- | --- |
| Top | A key: shaded blocks are sources word for word; plain text is the AI's, from the sources it names | *Week N at a glance*: summary, why it matters, a map of the week's concepts and the earlier ones they build on, one refresh question per earlier concept, and the week's biggest past-paper question, not to try yet |
| Per concept | The blended explanation (lecture clips with their key frame and a ▶ that plays it in the Lecture tab), *Check yourself* (answers folded), *Problems* with folded solutions, *More from your sources*, *Also uses* | The preview, a figure or key frame, *Guess before the lecture*, *Watch for in the lecture*, *Your questions* |
| Last section | **Consolidation and Review** (`review-wNN`): the week's idea, how concepts connect, what past papers ask, *Can you do these now?*, and a problem from each earlier concept | — |
| Solutions | Checked source solutions can become grading keys. Practice derivations remain labelled separately. | — |

Without writing (turned off, or it failed), a concept shows its sources as they are: figures, every
passage, then its problems.

### What each section says about itself

Each run builds a **generation report** (`bridge/report.ts`) that the pages, the Sources page and the
evaluation all read, so they never disagree. For each concept it records what the writing was given,
what code and the check took out (sentences citing nothing, claims rejected with the check's
reason), and the concept's **coverage**: whether its own sources have a definition, an intuition (a
figure or lecture clip counts), a worked example and a problem to practise. The reasons are cached
with the writing, so a week rendered again from the cache reports the same thing, byte for byte.

On the Reference, each concept's section ends with:

- **Not in your sources: …** (only when something is missing), naming what is missing and where to
  look: one of its own sources folded under *More from your sources*, else the nearest concept that
  has one (one its sources also need, a linked concept, its parent, then what the week builds on),
  else the Recite dialogue. Code writes this line; the model never fills a gap.
- **How this section was made** (folded): how many sources the writing was given and how many more
  were folded away or merged as near-copies, how many claims the check rejected and sentences were
  left out for citing nothing, and the reading time. What was taken out is **counted, never quoted**:
  page text reaches the AI's context and search, and a rejected claim is one the sources don't
  support. The words and the check's reasons are on the run's steps (see *Watching a run*).

The Overview's *at a glance* section has the same fold for the week's summary.

### For you

![With unchanged evidence, a new study gap refreshes the personal block while the shared explanation stays in place. Closed gaps remove the block on the next render.](figures/personal-block.svg)

A concept you have studied gets a **For you** block at the very end of its Reference section, from
what your dialogues left open in its study record: gaps, misconceptions and questions. Every page
job carries them (`study` in `pipeline.json`, `src/lib/for-you.ts`), and the Mac writes the block in
its own pass (`writeForYou`, `bridge/compose.ts`): at most two sources to look at again (each with
which open item it answers), a pitfall for a misconception, and one or two recall questions. Each
sentence passes the same check against its sources as the rest of the writing; a block that can't
be checked isn't shown.

It is cached by the concept's evidence **and** its open items, apart from the shared writing, so
the explanation above it never changes because a gap did (principle 3): a new gap rewrites only the
block. It is the section's last element, marked `data-personal`, and a refresh whose only change is
that block applies without a preview (`onlyPersonal`, `src/lib/pipeline.ts`). When a dialogue's
record changes what's open, padSync renders the affected weeks again (`maybeRefreshForYou`), at most
every six hours per course and only while none of the course's jobs is in flight. When every gap of
a concept is closed, its block goes on the next render; the record keeps everything.

## Step 4: back in padSync

The submitting client reconciles the final result with any new notebooks already
published from checked snapshots. A hold or manual review setting can keep a
new page pending. The client calculates impact before changing existing work.

- **Pages** go into the course's notebooks, one notebook per page, found by the page's `padsync-doc`
  id (`notebook.doc`); the first time, the notebook is created in the course folder. After that,
  page sections are matched by `data-concept`: a concept's section keeps its id, its pad and its ink
  while its printed side, title, sources and solution are replaced; new concepts get new sections; a
  concept that left the page sends its section to the orphan tray if it has ink or text (deleted if
  it has none), and brings it back if it returns. Your own pages stay below the page they followed.
- **Sources** the Mac processed are marked processed (unless a later scan found newer content);
  failures are marked failed with the reason, and **Process** retries them.
- Each processed source keeps what the check against the file took out (`ProcessedInfo` on its row):
  its units, the quotes dropped and why, maths pages shown as pictures, pages read by OCR and
  textbook pages skipped. The Sources page shows it beside the file's name, opening to the reasons.
- A summary line says what happened: `3 processed, 1 failed · Week 5 Reference: 2 new, 4 updated ·
  calendar: 3 added`. One result is limited to 2 MB; weeks that didn't fit get **Render weeks …**,
  and a week too big on its own leaves out pictures and says so.

**The semantic tree.** `bridge/page-tree.ts` and `bridge/pages.ts` distinguish
quoted material, generated claims, solution sources, figures and folds. The same
tree supplies HTML, text for the AI and per-concept metadata (`html.semantic`).
The bundle, retrieval and card collectors can use that metadata instead of
guessing structure from HTML. File imports and older pages can lack it.

**Refreshing an annotated course** (`src/lib/course-refresh.ts`) first shows, without writing
anything, what a finished job would change: pages added, updated, orphaned or removed, where the ink
on them ends up, and which flashcards rest on changed material. Nothing changes until **Apply**.
When a lecturer uploads a **revised PDF**, annotations move page by page to where the content now is
(`src/lib/pdf-migration.ts`); pages that don't match confidently wait in a placement tray for you.

![A matched concept keeps its section id and ink. A removed concept with notes moves to the orphan tray. A removed empty section is deleted.](figures/section-refresh.svg)

## Live workspace

On the Mac, open **Sources** and select the course. The SwiftUI workspace keeps model output
above a resizable original and page preview. **Auto** follows citations. **Compare**
shows the published version alongside the new one. **Run log** lists calls in sequence.
**Direct** changes instructions and the current call and token limits. Use **Create page** for a
new brief, **Actions** for section edits and **Review** to check the impact before
applying a proposal. **Topics** includes study priorities, exports and the orphan tray.
**Study** offers diagnostics, practice, exam setup, printable workbooks, reference sheets
and offline notebook PDF downloads. **Settings** controls future runs, publication and daily scheduling.
The sidebar stays available for importing, scanning and processing. Open a larger file preview
from a file’s context menu.

The native screens send data requests through the background course job service
(`src/lib/mac-sources.ts`). No Sources route or web sheet is mounted. A separate
local WebKit reader draws the same sanitized notebook column with bundled styles and
math fonts. Activities open in their own ephemeral reader without app handlers.

In the browser, open the course in **Sources**. **Pages** shows the notebook list.
Choose **Follow generation** to see
the latest draft or select an Overview or Reference to stay on it. The top pane shows the
model activity exposed by the provider. Below, the original file sits beside the rendered
page. Group pages by week, concept, source, run order or items needing attention.
**Compare published** puts the current notebook content alongside the selected version.
Select a quote to open its file, PDF page or recording time when known. Picking a file
pins it and scrolls to its first use on the page. Choose **Follow citations** to unpin it.

**Inspector** shows the step cards, prompts, text inputs, binary file sizes and structured
results that fit in the run history. Token counts reflect only calls with provider usage.
The **Plan** tab shows the call sequence. Its defaults apply to future jobs started in this
Mac or browser profile. For multiple weeks, AI planning adds a call to order the available weeks and choose
teaching strategies in light of study evidence. It skips the plain first pass. A bad plan
falls back to deadline order. The planner may request an additional interactive activity for a week. Each activity
adds a writing call and a review call. Overview and Reference keep their citation checks. A separate
reviewer prefers the first enabled fallback for checks, subject to availability. The call
limit counts top-level model invocations per job, including fallback attempts. Reaching
it waits for an increase in **Controls**. Zero removes the limit. A follow-up job has its
own allowance.

Use **Controls** to prioritize or skip a queued week, direct the remaining writing, retry
a flagged week or rewrite a concept. Overview and Reference share their writing calls.
Pause takes effect at a call or week boundary. The existing Sources chat accepts
`/pause`, `/resume`, `/next 5`, `/skip 5`, `/direct instructions` and `/repair 5`.
Use `/create 5 build a quiz about partitions` from Sources chat or enter the brief under
**Controls → Create custom page**. Workspace chat also accepts `/rewrite instructions`
for the selected section of a published notebook. Web chat can
offer a suggested command to run. Sending a command directly executes it.

The iPad course bar opens **Preview study pages** for the most recent pipeline job.
It can prioritize a week, send instructions and approve or hold a checked page during
the run. The read-only draft uses an isolated web view without scripts. Study and ink
belong in the synced notebook. The Mac and browser use the same sanitized HTML column
as the notebook, scaled to fit. Drafts can change or disappear during checking.

### Custom pages and independent revisions

Select **Browse published notebooks** to work with a section even after its run history
expires. Select the section and choose **Controls → Rewrite section**. The bridge runs a
separate job for this section using cached evidence, including for surveys and review
sections. Jobs in a course still share one execution slot. Another course can work in
parallel. The checked revision waits in **Review changes** in the submitting profile.
Each waiting result has its own job ID in IndexedDB, so later revisions cannot displace it.
Applying it updates only the targeted section, preserving its ID, order, solution and ink.

The studio accepts up to 24 sections with source IDs from the provided evidence.
The writer can add an HTML, CSS and JavaScript activity to each section. The bridge
escapes printed prose, inserts quotations from source units, asks a reviewer to check
claims and logic, and checks inline script syntax without executing it. Unresolved
issues appear as warnings. The student explicitly opens each activity. On the web
and Mac use **Open activity**. On iPad choose **Study activities** on the course.
The synced section stores both the printed notes and the self-contained activity.
The web viewer uses a scripts-only sandbox. The iPad uses an isolated ephemeral
web view with external navigation disabled. Activities must work without network
requests or external libraries. Closing an activity resets its working state.

![Two jobs in one course run sequentially but each pending revision keeps its own job id. Applying one leaves the other available for review.](figures/revision-jobs.svg)

### Publication, storage and scheduling

The bridge renders snapshots from complete blocks of streamed JSON or a growing output file where available,
then from writing batches, then from the checked page. Only a complete response goes
through verification and into the writing cache. A draft never creates a notebook.
The bridge writes to `/api/bridge/jobs/:id/workspace` under its current claim. Signed-in
clients read changes since a revision and submit controls at `/api/jobs/:id/workspace`.
The Worker stores the latest copy per artifact key, with a 10 MB threshold for model
artifacts, 16 MB for the job including pages, and a small reserve for controls. It prunes
finished artifacts after 30 days. An oversized artifact can be absent. Source text in
model inputs is included in this history. Binary inputs are represented by their sizes.

The client that submitted the job creates new notebooks as checked snapshots arrive,
under the job lock. Its sync sends them to the other devices. With that client closed,
the bridge can continue and previews can update, but publication and follow-up jobs
wait for the client to return. The final result remains the fallback for older bridges.
Changes to existing notebooks still use refresh review. A hold requests review, a
rejection excludes the revision from the final result, and neither deletes an existing
notebook. Review and apply an earlier checked version from run history to restore a page.
A text replacement is a student-authored section and drops its generated citations,
formatting and answer. The impact review covers the entire selected page revision.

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

Every model call a course job makes is shown as it happens, on the Sources page under **Study
pages** (`src/components/sources/PipelineRun.tsx`). Principle 4 (show the AI's work) organised by
principle 5: the run reads as its stages (*Concept tree*, *Mapping textbooks*, *Reading maths*,
*Picking passages*, *Tidying lecture clips*, *Writing*, *Week summaries*, *Checking against
sources*), each a folded group with its counts, its time and a bar of how the run's time went. A
stage opens on its own while it works or when something in it failed, and shows its working step's
latest line of thinking even when folded.

Each step is a card with the model, effort, state and time. Opened, it has up to four tabs:

| Tab | What it shows |
| --- | --- |
| **Kept** | What code made of the output: units kept and every dropped quote with its reason; citations dropped; claims the check rejected, each with the check's reason; which maths readings agreed; which tidy-ups were accepted |
| **It wrote** | The counts in the model's JSON, then the JSON itself (its start, when long), or why it failed |
| **Thinking** | Its thinking and text as they stream, keeping to the end unless you scroll up |
| **Given** | The files it was given, with their sizes |

Sub-agents a step consulted are cards inside it, with their Stop buttons. **How the AI worked on
recent runs** lists the course's last six runs, each opening to every step it took.

Nobody can answer a step's questions while it runs, so each step is told its time limit (20 minutes)
and that it may report problems with the task itself (a file it names is missing, the instructions
contradict the material) in `out/problems.md`. The bridge shows each line in the run's progress as
*<step>: problem reported: …*, so a broken input is visible even when the step still wrote its output.

![The bridge writes step cards. A socket hint tells the client to fetch changes since its last revision. Polling recovers missed notifications.](figures/step-updates.svg)

How it travels: the bridge's `StepLog` (`bridge/steps.ts`) makes a card (`a1`, `a2`, …) when a call
starts, updates it as thinking and text stream (sent at most every 0.7 s, a dozen cards per
request) and finishes it with what was written. Pipeline code reports what it kept through
`deps.outcome(label, markdown)`, matched to the call by its label, so every label is unique within
a run (`Week 5: write C5.1, C5.2`, `Read the maths again, to compare: L09.pdf, pages 3, 4`). A
step's sub-agents get the step's id as a prefix (`a12t1`), so many steps' sub-agents never share an
id. Cards are stored beside chat sub-agent cards in `job_subtasks` (`POST
/api/bridge/jobs/:id/steps`); the page reads only what changed since its last look (`GET
/api/jobs/:id/steps?since=`) when the room says the run changed: every step update, claim, progress
line or cancel of a job outside a chat sends devices `{t: "job", jobId}` over the sync socket
(`jobHint`, `worker/src/api/jobs.ts`), the way a chat turn sends `{t: "chat"}`. Hints that come
together make one look; polling stays as a backstop (every 8 s with the socket open, every second
without). The course-job loop (`src/lib/course-jobs.ts`) wakes on the same hint, so a run's finish
is applied at once.

Above the steps, a bar shows how far the run's current stage is (*Source 3 of 7*, *Week 2 of 5*)
with the time left at its pace so far, and the Library's course card shows the count. Both come from
the progress lines: the pipeline writes `(i/n) …` as it starts each source and each week
(`runFraction` reads the last one). A finished run keeps its steps
for 30 days. A bridge talking to an older Worker turns steps off for that run and sends progress
lines only; the progress lines are still there, folded under the steps.

## The HTML page format

The pipeline's pages are plain HTML files, which you can also write by hand and import
(`src/lib/html-page.ts`; try `public/samples/cs1231s-week05.html`):

```html
<!doctype html>
<html>
<head>
  <title>CS1231S · Week 5 Reference</title>            <!-- the notebook's name -->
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

- Any HTML, inline SVG and MathML. Pictures as `https:` addresses or inline `data:` images, so the
  file is self-contained. Relative addresses are dropped.
- **No scripts.** The page is rendered inline, not in a frame, so the lasso's *Copy image*, exports
  and the iPad renderer capture it like any other content. Scripts, frames, forms, event handlers and
  `javascript:` links are removed by [[DOMPurify|dompurify]] on import and again on every render. Fold-out
  `<details>` and links to a problem's sheet do respond to taps on the web. A fold opens **over** the
  page, in a card under its summary, instead of pushing the rest down, so handwriting near it never
  moves; one that starts open keeps its room when closed. The study blocks' Show chips (answers,
  reasons, definitions, recall) work the same way (`src/lib/page-taps.ts`, `StudyBlocks.tsx`).
- **CSS is scoped** to the page column with [[CSS scoping|scope-css]] (`@scope (.html-page)`), so a page can't
  restyle padSync. `html`, `body` and `:root` selectors mean the page column; `@import` is dropped;
  `url()` takes only `data:` and `https:`. padSync's own defaults have zero specificity, so the
  page's rules always win. Pages are light-themed, like paper.

## Priority

![With other factors equal, urgency rises from one third two weeks before a quiz to one half one week before and one on the day.](figures/urgency.svg)

Under the concept tree, **By priority** orders concepts by importance × urgency × how much you'd
forget (`src/lib/priority.ts`):

- **Importance**: what the course's files spend on the concept and the concepts under it (past-paper
  marks and questions, problems, lecture time, passages and figures), each as a share of the most any
  concept gets. Neutral until something is processed.
- **Urgency**: the next exam or quiz after the week the concept is taught: 1 on the day, ½ a week
  before, ⅓ two weeks before. Deadlines don't count.
- **Mastery**: 60% your flashcards' current recall for the concept (from their [[FSRS|fsrs]] state; a card
  never answered counts 0) and 40% the dialogues' verdict (satisfied by you and the AI, reviewed,
  minus open gaps). Without cards, nothing counts as learned.

The top quarter is **High**, the next third **Medium**. Priority only orders and labels; nothing is
hidden or demoted.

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
  over 300 MB are skipped. Setup:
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
  Reference section 0–2 on accuracy, maths, grounding, nuance, coherence and pitch, with a reason,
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

![Rewrite saves a concept note on the course. Later jobs use it with the original sources until Undo rewrite removes the note.](figures/rewrite-note.svg)

Under **Study pages**, *Pages to improve* lists the concepts whose sections aren't working, judged by
what happened after students read them (`src/lib/struggle.ts`): every gap their dialogues recorded
(open ones count twice), each misconception once more, and, with at least three cards, low recall.
**Rewrite** saves what was hard (the gaps' own words) on the course as a writing note and renders
that week again: the note goes into that concept's evidence, so only its section is written again,
from the sources and checked as always, and its *How this section was made* says so. Every later
page job sends the note, so the rewrite stays; **Undo rewrite** takes it away. **Export for
evaluation** downloads the scores, concept ids and numbers only, for `pipeline-eval compare
--weights`.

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
The historical design and evaluation plan is in `docs/course-generation-plan.md`.
