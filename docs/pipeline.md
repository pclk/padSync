# The source pipeline

How a course's files become the weekly **Overview** and **Reference** pages (plan:
`anki-card-studio/docs/STUDY-PIPELINE-PLAN.md` §4–§9, phase B1). padSync asks; the Mac does the
work. Code: `bridge/pipeline.ts` (the steps), `bridge/pages.ts` (the page template),
`bridge/calendar.ts`, `bridge/canvas.ts`, `bridge/panopto.ts`, `bridge/lectern-export.ts`,
`bridge/extract.py`; in padSync `src/lib/pipeline.ts` and `src/components/sources/PipelinePanel.tsx`.

```
 Canvas, Panopto ──(Update sources)──▶ ~/padSync/Courses/CS1231S/ ◀── files you put there
                                      │ scan: source rows, new / changed / gone (docs/sources.md)
                                      ▼
  syllabus ──(Propose concepts)──▶ concept tree ──(you approve)──▶ stored on the course folder
                                      │
  new & changed files ──(Process)──▶ text ──▶ AI picks passages ──▶ code checks each quote is in the file
                                      │            {concept: passage | problem | exercise}, cached on the Mac
                                      ▼
                     weeks touched ──▶ Overview + Reference (fixed template, quotes cited, AI commentary marked)
                                      ▼
            padSync: pages into the course's notebooks by concept · sources marked processed · calendar updated
```

All of it is on the course's **Sources** page (open the course folder → **Sources**), in **Study pages**.

## 1. Concepts

**Propose concepts from the syllabus** sends a `pipeline` job (step `concepts`). The Mac reads the
course's admin files (syllabus, schedule, announcements) in full and the first pages of everything
else, and the AI drafts a tree: ids `C5`, `C5.1`, `C5.1.2` (at most four levels), each with the
week it is first taught. You untick what you don't want and **Approve**, or say what to change and
**Ask again**. The tree is stored on the course folder (`course.concepts`, `course.weeks`), so every
device has it.

Once approved, a concept's id never changes: sections, ink and dialogues are filed under it.
**Look for new concepts** later only adds; approved concepts are kept exactly as they are.

## 2. Process

**Process N sources** sends the approved tree and the course's source rows (step `process`). For
each new, changed or failed file the Mac:

1. checks the file still has the content the last scan saw (otherwise: *Update sources again*);
2. reads its text: PDFs, DOCX and PPTX through `bridge/extract.py` (pypdf, run with `uv`), text
   and code files as they are, notebooks cell by cell, and **recordings transcribed** on the Mac
   (Parakeet, the bridge's speech model: sentence and word times, about a minute per lecture hour
   once loaded). Scanned PDF pages are read by OCR (macOS's own Vision text recognition, through
   ocrmac), and the result says how many pages were, since OCR can misread. For a PDF the bridge
   also notes which pages have pictures or drawings;
   - **Maths read from the page** (`bridge/math-pages.ts`). A PDF's text layer flattens maths
     (21/41 comes out as `21 41`, 10² as `102`), runs words together, and turns formulas set in
     maths fonts into noise. A page that looks like that is rendered and the AI transcribes it to
     Markdown with LaTeX, **twice, independently**. A transcription is kept only when its words
     match the text layer (reliable for prose, not maths) and the two readings agree on every digit
     and sign in the same order, and on nearly every word; when they don't, a third reading decides.
     A page with no agreement is shown on the pages as its picture, and the result says which.
     Checked transcriptions are cached in `.padsync/transcriptions/`;
   - **Textbooks** of 80 pages or more are mapped to the tree first (`bridge/book-outline.ts`):
     each section is *teaches*, *prerequisite*, *deeper* or *unrelated*, and only the unrelated
     ones are skipped, since background and a cleaner proof help with what is examined;
3. asks the AI, in parts of about 60,000 characters (split at a page, else a heading or a numbered
   item), for its **units**: passages (definitions, theorems, explanations, each with its **role**:
   definition, intuition, theorem, proof, worked example, application, pitfall, notation,
   motivation or summary, and its **level**: first look, core or deeper), problems (with title,
   marks, past-year flag, and the solution only if the file has it) and exercises, each with its
   concepts, primary first. Admin files also give
   dated **events**. **Figures**: on pages that have one, the AI can pick a figure (a diagram,
   graph, table) with a title and its caption. For a recording the passages are **clips**: stretches where the lecturer
   explains a concept, quoted from the transcript, with their start and end times; admin talk and
   chatter are skipped;
4. **checks every quote word for word** against the file (a figure must be on a page that has
   one, and its caption on that page) (whitespace, typographic quotes and
   hyphens aside). A quote that isn't there, or that names no concept from the tree, is dropped
   and counted. The page number (or a clip's time) is where the quote was found, not what the AI
   said. A problem's **solution** must also be its own, not just somewhere in the file: it's looked
   for after the problem; one printed under a later question (worked solutions) is that question's;
   two problems can't share one; and an answer key runs in the questions' order, so a swapped pair
   loses both. The problem is kept without its solution, and the reason is listed. A solution that
   passes runs on in the file, line breaks and all, to where the next question starts (its label at
   the start of a line, "Q10.2", "A3", or the next "Solution:"): the AI copies only its opening lines.
   Sources processed before this are extended once, from the cached text, without the AI. **Answers in
   another file** (`bridge/pairs.ts`): `tut05qns`/`tut05ans_post`, `… qns`/`… solns` (or `soln`),
   `midterm24s1_qns`/`…_answer_sheet_ans`, in the same folder, are a pair. Each is broken down on
   its own; when the pages are made, a problem takes the solution of the answer file's copy of it
   (the same question number, or the same wording) and that copy is folded into it;
5. makes the **pictures**: each figure is cropped from its page (the bounding box of the page's
   drawings and pictures; a slide whole) at most 900 px wide, and each lecture clip gets a **key
   frame** from the recording, 640 px wide. They're small JPEGs in `.padsync/figures/`, put in the
   pages inline, so the pages stay self-contained;
6. caches the result in `<course>/.padsync/units/<sha256>.json` (and the text in `text/`). The
   folder is hidden, so scans skip it. An unchanged file is never read twice; a moved one keeps
   its units; ids come from the quote's text, so an edited file keeps the ids of what didn't change.

A processed recording also goes into **Lectern** (`~/Lectern/library/<CODE>/`, the library the
bridge serves to padSync's Lecture tab): hard-linked, not copied, with the transcript as its
subtitles and searchable words, one chapter per concept clip (`C5.1 Equivalence relations · …`)
and its worked problems as examples. A recording the `lecture-exam-prep` skill already put in that
module (the same length, within two seconds) isn't added again; the links go to the skill's
curated version instead. Only sources whose id starts with `ps-` are ever written. `"lectern":
false` in bridge.json turns this off.

Then every **week touched** (the weeks of every concept the new units serve, and those a changed
file's old units served) is written and rendered from all the units in use. A unit is filed under
each concept it names, not only its first.

### Writing the pages

The **Overview** is read *before* the lecture (Survey & Question: get curious, know what to look
for); the **Reference** *after* it (Read, Recite, Review: one explanation per concept that blends
every source's angle, then its problems). The Overview's concepts come most important first, with
**High priority** marked: padSync sends its priorities with each page job (`src/lib/priority.ts`:
importance in the course's files × how soon it's examined × how little you know it yet). The AI
writes the pages, but only from the sources (`bridge/compose.ts`):

1. **Per concept**, the AI gets its sources (near-duplicates folded together: the two lecture
   groups' copies of a slide, a summary repeating the lecture; the course's own copy represents
   them, "also in …" names the rest) and its problems, and arranges them into blocks: a source
   **shown** as it is; its own short **sentences** joining them, each citing the sources it rests
   on; two or three sources **compared** side by side where they differ (notation, rigour, angle);
   **pitfalls**; a **worked example** (a problem with its solution); then 2–3 **check yourself**
   questions and the problems easiest first. For the Overview: a two-sentence **preview**, a
   **question to guess** before the lecture (answered in the Reference) and what to **watch for**.
   Small concepts share a call; a week is a few calls.
2. **The week**: a summary, why it matters and the week's one idea, from the checked previews.
3. **The check**: every sentence the AI wrote goes, with the full text of what it cites, to a
   checking pass that rejects anything the sources don't support (with a sub-agent from another
   model family when the student's setting allows one, docs/harness.md). Code has already dropped
   anything citing nothing, or a source the concept doesn't have. Rejected sentences are left out
   and counted in the result. Writing that couldn't be checked isn't shown.
4. The checked writing is cached in `.padsync/compose/` by its inputs, so **Render all pages
   again** writes nothing new unless a concept's sources changed.

| | **Reference** (`cs1231s/w05/reference`) | **Overview** (`cs1231s/w05/overview`) |
| --- | --- | --- |
| Top | A key: shaded blocks are the sources word for word; plain text is the AI's, from the sources it names | **Week N at a glance** (`survey-wNN`): the summary, why it matters, a **map** of the week's concepts and the earlier ones they build on (inline SVG), **Refresh first** (one question per earlier concept, from its own writing), **Where this is heading** (the week's biggest past-year question, not to try yet) |
| Per concept | The blended explanation (a lecture clip, with its key frame, is marked **Lecture**, cited by time, with a ▶ the **Lecture** tab plays; it reads tidied: the model takes out false starts and fillers and splits run-on speech into sentences, and code accepts the tidy-up only if it deleted words and changed punctuation, never added, changed or reordered one, and kept every negation and number (`bridge/clips.ts`); otherwise just fillers and stutters such as "um" and "the the" go. The words as heard are folded under *As said*) · *Check yourself* (the Overview's question answered first; answers folded) · *Problems*, each with its **solution folded** under it (from the answer file when that's where it is) · *More from your sources*: everything the explanation didn't show, folded · *Also uses* | The preview · a figure (or a lecture key frame) · *Guess before the lecture* · *Watch for in the lecture* · *Your questions* |
| Last section | **Consolidation & Review** (`review-wNN`): the week in one idea, its concepts and the earlier ones they build on, *What past papers ask* (which papers ask about each concept), *Can you do these now?*, and a problem from each earlier concept (mixed in); the week's review dialogue happens here (docs/study.md) | — |
| Solutions | Also the section's hidden solution, which the AI grades with | — |

Without writing (turned off, or it failed), a concept shows its sources as they are: figures, every
passage, then its problems. Every quote, problem and written sentence carries
`data-source="<source id>"` (a sentence, every source it cites), so removing a source finds it;
headings carry `data-frame`, so a section with only headings left counts as empty
(docs/sources.md).

### Before a run

Under **Process N sources**, padSync estimates the run before it starts (`src/lib/pipeline-estimate.ts`):
the AI calls and minutes, as a range from the files' sizes (about 35 KB a PDF page, the median of
CS1231S's and MA1521's), from "no page needs reading as maths" to "every page does", a book read
in part after its outline, a recording by the hour, and the weeks written afterwards. Beside it,
how much the pipeline's login has left (Settings → Models), or when it's usable again if it's at its
limit. Maths pages are read 4 to a call, 3 calls at once.

## 3. Back in padSync

The device that asked applies the result (any device with the Sources page open picks up a job
still running; a result is applied once, recorded on the course):

- **Pages** go into the course's notebooks, one per page, found by the page's `padsync-doc`
  (`notebook.doc`). The first time, the notebook is made in the course folder. After that, section
  by section on `data-concept`: a concept's section keeps its id, pad and ink while its page side,
  title, sources and solution are replaced; new concepts get new sections; a concept that left the
  page sends its section to the **orphan tray** if it has ink or text (deleted if it has none), and
  brings it back if it returns. Your own sections stay below the page section they followed.
- **Sources** the Mac processed are marked processed (if a scan since hasn't found newer content);
  failures are marked failed with the reason, and **Process** retries them.
- The line under the tree says what happened: `3 processed, 1 failed · Week 5 Reference: 2 new, 4
  updated · calendar: 3 added`. Weeks that didn't fit in one result (2 MB) get **Render weeks …**;
  **Render all pages again** re-renders every week from what the Mac has (after approving new
  concepts, say). No AI reads the files for that; only concepts whose sources changed are written
  again.

Pictures make pages big. A week too big for one result leaves out the Reference's pictures,
then the Overview's, and says so; other weeks wait for **Render weeks …**.

## Checking quality

`scripts/pipeline-eval.ts` runs the pipeline on a real course folder without padSync, with its own
tree, state and caches under `--out`, and writes the week's pages there as HTML:

```
node scripts/pipeline-eval.ts MA1521 concepts --out ~/padsync-eval/ma1521
node scripts/pipeline-eval.ts MA1521 process --only 'Week 05|lec_week05' --out ~/padsync-eval/ma1521
node scripts/pipeline-eval.ts MA1521 pages --weeks 5 --out ~/padsync-eval/ma1521
```

Render the same weeks before and after a change and compare them side by side.

## Priority

Under the concept tree, **By priority** orders the concepts by importance × urgency × what you'd
forget (plan §4.3; `src/lib/priority.ts`):

- **Importance**: what the course's files spend on the concept and the concepts under it: past-year
  marks and questions, problems, lecture time, passages and figures, each as a share of the most
  any concept gets. The pipeline sends these counts with every result (`course.stats`). Before
  anything is processed it's neutral.
- **Urgency**: the next exam or quiz in the admin files (`course.assessments`) after the week the
  concept is taught: 1 on the day, ½ a week before, ⅓ two weeks before. Deadlines don't count.
- **Mastery**: the dialogues' verdict (docs/study.md) blended with the mean recall now of the concept's cards (cards whose `concept` is it or under it,
  in the course's notebooks), from their FSRS state; a prompt never answered counts 0. Without
  cards it counts as nothing learned.

The top quarter is **High**, the next third **Medium**. Priority only orders and labels: nothing
is hidden or demoted.

## The calendar

Course events (lectures, tutorials, deadlines, quizzes, exams) found in admin files go to your
**main** Google Calendar. padSync only ever lists, changes and deletes events it made: each has
the private properties `padsyncCourse` and `padsyncKey`. An event's key (`L08`, `midterm`) is the
same in every file, so an announcement that moves the midterm moves the event (the newer file
wins). An event no longer in any file is deleted; a run that found no events at all changes
nothing.

Setting it up, once:

1. In Google Cloud, make a project, enable the Google Calendar API, and create an OAuth client of
   type **Desktop app** (add yourself as a test user on the consent screen).
2. Add it to `~/.config/padsync/bridge.json`:
   `"calendar": { "clientId": "….apps.googleusercontent.com", "clientSecret": "…" }`
   (optional: `"calendarId"`, default `primary`; `"timeZone"`, default this Mac's).
3. `node bridge/padsync-bridge.ts calendar` signs in in the browser and saves the refresh token.
   `"calendar": false` turns it off.

## Canvas

With a course linked, **Update sources** first downloads its Canvas files into
`<course>/Canvas/<Canvas folder>/` and each announcement into `Canvas/Announcements/<date>
<title>.md` (classed as admin, so dates in them reach the calendar). It only downloads: nothing
is uploaded or deleted. A file of yours at the same path is never overwritten (Canvas's copy gets
" (Canvas)"); a newer version on Canvas replaces the copy it downloaded before. Files over 300 MB
are skipped.

```
pbpaste | node bridge/padsync-bridge.ts canvas --base https://canvas.nus.edu.sg --course CS1231S=12345
```

The token comes from Canvas → Account → Settings → **New access token**; the course id is the number
in the course's Canvas address. Add more courses with `--course` (the saved token is kept; add
`--new-token` to replace it). Some courses hide **Files** from students: the scan then says so, and
those files go in by hand.

## Panopto

With a course linked, **Update sources** first lists its Panopto folders and downloads the
recordings it hasn't got into `<course>/Recordings/` (named by their Panopto titles), so the scan
finds them as video sources. It's yt-dlp's own Panopto support, the same route as the
`panopto-ytdlp.user.js` userscript (Panopto's DeliveryInfo for each session), signed in with your
browser's Panopto cookies. Downloads only; a recording already downloaded is never fetched again
(`<course>/.padsync/panopto.json`); one that failed is tried again next time. Half-finished
downloads (`.part`) are left out of the scan.

```
node bridge/padsync-bridge.ts panopto --course CS1231S='https://mediaweb.ap.panopto.com/Panopto/Pages/Sessions/List.aspx#folderID="…"' --browser chrome
```

- The folder URL is the course's Panopto folder (open it from Canvas, then *Open in Panopto*).
  More than one: repeat `--course`. A single recording's `Viewer.aspx?id=…` works too.
- Sign-in: `--browser chrome` (or safari, firefox, edge, brave, arc…) reads that browser's Panopto
  cookies each time; stay signed in to Panopto there. Or `--cookies <file>`: a cookies.txt export
  (it expires with your Panopto session). Chrome asks for Keychain access the first time.
- The command lists each folder before saving, so a wrong URL or sign-in shows at once. Panopto
  answers an unsigned listing with an error that yt-dlp treats as an empty folder; the bridge
  reports it as a sign-in problem instead.
- Needs `brew install yt-dlp ffmpeg`. Recordings in Panopto's `.panobf` format can't be downloaded.

## Is this Mac ready?

```
node bridge/padsync-bridge.ts doctor CS1231S          # --deep also signs in to Panopto
```

One line per thing the pipeline needs (padSync, Claude, uv and the PDF/OCR packages, ffmpeg, the
speech model, the course folder and its syllabus, Canvas, Panopto, the calendar sign-in, Lectern),
each with how to fix it. It changes nothing; it exits 1 while something required is missing.

## The bridge

- The job kind is `pipeline`; bridges advertise the `pipeline` feature (with `sources`), and the
  Worker hands a pipeline job only to a bridge running the agent it names. A bridge runs course jobs
  (Update sources with its downloads, and the pipeline) **beside** its other jobs, so chats and
  dialogue go on during a long run, and **side by side** across courses: up to three at once
  (`"courseJobs": 3` in bridge.json, 1–8). One course's jobs run in turn, never together (they
  share its folder and `.padsync/`): each claim names the courses busy on the Mac and the Worker
  skips their jobs until they finish.
- The app tracks course jobs for the whole app (`src/lib/course-jobs.ts`), not the panel that
  started them: start Propose concepts for one course, go elsewhere, start another course's, and
  each result is applied when it lands, wherever you are, with a notice linking back. The Library
  marks a course with a job in flight. The jobs and each course's results are kept in
  localStorage, so a reload or another tab picks them up; a result is applied once, by whichever
  tab gets there first (Web Locks).
- Each AI task runs the job's agent (Claude by default) in a fresh job folder with only its input
  files, allowed to read them and write its answer to `out/` (no shell, no web).
- Progress (the last lines) shows on the Sources page while it runs; Cancel stops it.
- `node bridge/padsync-bridge.ts status` shows the calendar, Canvas and Panopto set-up and
  whether `uv` (PDF text, transcription) and yt-dlp are there.

## Not yet

- Cuts and pause trimming for pipeline recordings in Lectern: that is still the skill's curated
  pass; a pipeline recording plays in full, with chapters.
- Figures from DOCX files, and shapes drawn in PowerPoint (a PPTX slide's figure is its largest
  picture; export the slides to PDF for drawn diagrams).
- Survey questions filling *Your questions* (they need the per-concept dialogue history, plan §8).
