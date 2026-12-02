# Sources

The files a course's material comes from, and what happened to each (plan:
`anki-card-studio/docs/STUDY-PIPELINE-PLAN.md` §9). Code: `src/lib/sources.ts`,
`src/components/sources/SourcesView.tsx`, `bridge/sources.ts`.

## A course

A course is a library folder with a course code: open the folder, then **Sources** under its
name, then **Make it a course**. The code is the name of the course's folder on the Mac:

```
~/padSync/Courses/CS1231S/          (bridge.json "sources": { "root": "…" } moves it; false turns scans off)
  Admin/Syllabus.pdf
  Week 5/L09 notes.pdf
  Recordings/L09.mp4
  Tutorials/T5.pdf
```

Notebooks in the folder (or any folder inside it) are the course's notebooks.

## The page

Laid out like a notebook: the course's files on the left (by class, with their state and a tick to
process just those), the picked file in the middle, and on the right a **Chat** about the files, the
**Study pages** the pipeline makes from them, and the **Orphans** tray. On a narrow screen the side
panels open over the file.

The file is read from the Mac: the bridge serves the course folder beside the lectures
(`/files/<course>/<path>`, bridge/lectern.ts), with the same ticket, only regular files inside that
course's folder (no `..`, hidden names or symlinks out), and text of any kind as plain text. PDFs
render a page at a time as they scroll into view, with a page box to jump; Markdown reads as a
document (MarkdownPreview: the app's Markdown with maths, colours and callouts, raw HTML sanitised,
front matter as a header, an outline of its headings, and the source a tap away; pictures and links
relative to the file resolve inside the course folder, so a link to another course file opens it;
pages saved from a course website read as they looked: pandoc's grid tables, with cells spanning
rows and columns, simple and multiline tables, text laid out in columns like a calendar, and lines
kept as lines, src/lib/pandoc-blocks.ts);
pictures, video and audio play; other files can be downloaded. The chat sends the course's file list
and the file on screen: for a PDF, the text of the page you're on and its neighbours.

## Update sources

**Update sources** queues a `sources` job. The Mac bridge that's awake takes it (bridges advertise
the `sources` feature; older ones never do, and the page says it's waiting), scans the course
folder and returns the list as the job's output: each file's path, size, time, SHA-256 and class.
No agent runs and no file leaves the Mac. Hidden files and symlinks are skipped; at most 1,000
files a course. You needn't stay on the page: the scan is a course job (docs/pipeline.md, The
bridge), applied when it lands wherever you are, and other courses' scans run alongside it.

The device that asked compares the scan with the course's `source` rows:

| Found | Becomes |
| --- | --- |
| A path not seen before | a new source, **New** |
| Same path, same fingerprint | as it was |
| Same path, new content | **Changed** if it had been processed, else still **New** |
| A missing file's fingerprint at a new path | the same source, moved |
| A known path missing | **Gone** (kept; removing it is your call) |
| Processed content back after being gone | **Processed** |

Classes, from the extension and folder names: video (`.mp4`, `.mov`, `.m4a`…), admin (syllabus,
schedule, rubric, scope…), problem (tutorial, lab, assignment, past year, exam, quiz…), interactive
(`.ipynb`, `.py`, `.java`…), readable (everything else).

## Provenance and removing a source

Whatever is made from a source says so:

- a section lists it in `data.sources` (`{ attachmentId: <source id> }`), and
- every element of a padSync HTML page taken from it carries `data-source="<source id>"` (a quote,
  a figure), as in `docs/html-pages.md`.

**Remove…** first shows the trace: each section that lists the source or has pieces of it, and how
many. Removing then takes those pieces out of the pages and the source out of `data.sources`. A
section with nothing left (its page held only that source's pieces, and it has no other content
or source) is **orphaned**: hidden from its notebook on every device, but kept with its ink in the
course's **orphan tray** at the bottom of the page. **Put back** returns it to its notebook. The
file on the Mac stays; the next Update sources finds it again unless it is moved out.

## Processing

**Processed** is set by the pipeline once it has turned a source into pages (docs/pipeline.md):
the **Study pages** panel on this page. **Mark processed** still sets it by hand (for a file you
don't want processed, say). A file the pipeline couldn't read is **Failed**, with the reason under
its name; **Process** tries it again.

With a course linked to Canvas or Panopto, Update sources first downloads its files and
announcements into `<course>/Canvas/` and its recordings into `<course>/Recordings/`
(docs/pipeline.md).

## Not yet

- Uploading readable sources to the cloud (the iPad gets them through the generated pages).
