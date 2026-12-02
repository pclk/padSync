# The source pipeline

How a course's files become the weekly **Overview** and **Reference** pages (plan:
`anki-card-studio/docs/STUDY-PIPELINE-PLAN.md` §4–§9, phase B1). padSync asks; the Mac does the
work. Code: `bridge/pipeline.ts` (the steps), `bridge/pages.ts` (the page template),
`bridge/calendar.ts`, `bridge/canvas.ts`, `bridge/extract.py`; in padSync `src/lib/pipeline.ts` and
`src/components/sources/PipelinePanel.tsx`.

```
 Canvas ──(Update sources)──▶ ~/padSync/Courses/CS1231S/ ◀── files you put there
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
   and code files as they are, notebooks cell by cell. A PDF with no text (a scan) fails with that
   reason; OCR isn't built;
3. asks the AI, in parts of about 60,000 characters, for its **units**: passages (definitions,
   theorems, explanations), problems (with title, marks, past-year flag, and the solution only if
   the file has it) and exercises, each with its concepts, primary first. Admin files also give
   dated **events**;
4. **checks every quote word for word** against the file (whitespace, typographic quotes and
   hyphens aside). A quote that isn't there, or that names no concept from the tree, is dropped
   and counted. The page number is where the quote was found, not what the AI said;
5. caches the result in `<course>/.padsync/units/<sha256>.json` (and the text in `text/`). The
   folder is hidden, so scans skip it. An unchanged file is never read twice; a moved one keeps
   its units; ids come from the quote's text, so an edited file keeps the ids of what didn't change.

Recordings are skipped: they go through Lectern's `lecture-exam-prep` skill on the Mac.

Then every **week touched** (the weeks of the concepts the new units are filed under, and those a
changed file's old units were under) is rendered from all the units in use:

| | **Reference** (`cs1231s/w05/reference`) | **Overview** (`cs1231s/w05/overview`) |
| --- | --- | --- |
| Per concept | *How the sources put it*: every passage, quoted and cited (course material first, textbooks after) · *Commentary (AI)*: at most three sentences comparing the sources, the only words the AI writes · *Problems* (past-year first) · *Exercises* · *Also uses* (the cross-linked concepts) | The gist (the shortest whole passage) · *You'll be asked*: two problems, past-year first · *Your questions* |
| Solutions | Not on the page: the section's hidden solution, which the AI grades with | — |

Every quote and problem carries `data-source="<source id>"`, so removing a source finds it;
headings carry `data-frame`, so a section with only headings left counts as empty
(docs/sources.md).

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
  concepts, say). No AI reads the files for that, only the commentary is written again.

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

## The bridge

- The job kind is `pipeline`; bridges advertise the `pipeline` feature (with `sources`), and the
  Worker hands a pipeline job only to a bridge running the agent it names. A bridge runs one at a
  time, **beside** its other jobs, so chats and dialogue go on during a long run.
- Each AI task runs the job's agent (Claude by default) in a fresh job folder with only its input
  files, allowed to read them and write its answer to `out/` (no shell, no web).
- Progress (the last lines) shows on the Sources page while it runs; Cancel stops it.
- `node bridge/padsync-bridge.ts status` shows the calendar and Canvas set-up and whether `uv`
  (for PDF text) is there.

## Not yet

- Recordings: Panopto downloads, and the video steps (key frames, concept tags on chapters) in
  Lectern's skill.
- Figures: the Overview is meant to be figures first; extracting them from PDFs (and slide images)
  isn't built, so it leads with the gist quote.
- OCR for scanned PDFs; maths from PDFs comes through as text, not LaTeX.
- Priority (importance × urgency × mastery, plan §4.3) and the "new" marker on reopened concepts.
- Survey questions filling *Your questions* (they need the per-concept dialogue history, plan §8).
