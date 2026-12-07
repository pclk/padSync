# Course generation: plan

How to make the pipeline's study pages (the weekly **Overview** and **Reference**,
[Courses and the pipeline](developer/10-courses-and-pipeline.md)) help the student understand more,
sooner. Each phase is ordered by the [philosophy](developer/00-philosophy.md)'s priorities, and each
step says which principle it serves and which it trades against.

Status: **built** (December 2026). What remains needs the owner: hand-scored samples, reference trees, live runs with a real model, and the iPad passing study rows to its renderer; each is marked **pending** under its step. Tick a step's checklist only after recording beneath it what changed, the
exact commands run and their results. A check that needs a real course, a live model or two physical
devices is recorded as **pending** and left unticked.

## What's true today

The facts this plan is built on (December 2026, `native-app` branch):

- **Writing ignores the student.** `composePrompt` (`bridge/compose.ts`) receives a concept's sources
  and problems only. The study record (`StudyData` in `src/lib/types.ts`: open questions, gaps,
  misconceptions, summary) reaches chat and dialogue through `study.md`, never the pipeline.
  `pipeline.json` carries a concept `priority` list and nothing else about the student.
- **The written output is cached by its evidence.** The key is `hash([COMPOSE_VERSION, evidence])`. The
  same sources always give the same writing, which keeps a regenerated page (and the ink beside it)
  stable. Anything that varies per student must keep out of that key.
- **The check's reasons are thrown away.** The verify pass writes `{ key, why }` for each rejected
  claim; `writeWeek` keeps only the keys and adds a count to `warnings`. Breakdown drops come back as
  `processed[].dropped: number`. The web shows the first six warnings as a note
  (`recordApplied`, `src/lib/course-jobs.ts`). Nothing is attached to the page it concerns, and a
  cached week reports nothing at all.
- **Thin concepts fail silently.** The prompt says "if the sources are too thin, leave it out".
  Passages carry a `role` (definition, intuition, worked-example, …) from the breakdown, so code
  *can* tell what a concept lacks, but nothing does.
- **The Overview's *Your questions* is an empty slot** (`renderOverview`, `bridge/pages.ts`), though
  the study record holds the questions asked in the Survey dialogue.
- **One job returns one result.** The Worker accepts result files only with a job's final `done`
  update (`worker/src/api/jobs.ts`). A run returns every touched week together, up to
  `PAGE_BUDGET` (1.8 MB); weeks that don't fit come back as `deferredWeeks` and wait for the
  student to press **Render weeks …**. Weeks are written in ascending order, not by urgency, and a
  week's composing batches run one after another.
- **Changing a prompt rewrites everything.** Bumping `COMPOSE_VERSION` misses every cache entry, so
  the next run rewrites every concept in the course before any page appears.
- **Quality is judged by eye.** `scripts/pipeline-eval.ts` writes a week's pages as HTML to compare.
  `scripts/corpus-check.mjs` and `tests/fixtures/corpus/RUBRIC.md` (FT-012) score generated items
  on a 0–2 rubric by hand. The concept-tree recipe has never been evaluated on real courses.
- **Already fixed**, no longer reasons to act: partial scans (PS-031), runaway transcription
  workers (PS-033), stale breakdown reuse (PS-034), lost finished results (PS-070) and per-deck
  Office extraction (PS-100).

## Order of work

| Phase | What | Serves | Why in this order |
| --- | --- | --- | --- |
| **0** | Measure: metrics, a judge and a concept-tree evaluation | 1 | Every later change edits prompts or page shape. Without a baseline, nobody can tell if a change helped |
| **1** | Show the work: a generation report on every page and source | 4, 1 | Cheap, carries no risk to pages, and Phase 0's metrics come from the same data |
| **2** | Understanding: name what's missing, live *Your questions*, a *For you* block | 1 | The largest gain, but it changes page content, so it needs Phases 0–1 to judge it |
| **3** | Speed: urgent weeks first, plain pages at once, parallel writing, gentle upgrades | 2, 3 | Restructures how jobs run. Safer once the page shape has settled |
| **4** | The outcome loop: pages that aren't working come back to be improved | 1 | Needs Phases 1–2's data and some weeks of real use |

Phases 1 and 3 touch different files and can run side by side once Phase 0 is done.

---

## Phase 0 · Measure

### 0.1 Generation metrics in `pipeline-eval`

**Deliver.** The `pages` step writes `metrics.json` next to the HTML. It covers the course, each
week and each concept:

- **Breakdown:** quotes proposed, quotes dropped (and why: not in the file, no known concept, figure
  not on the page, solution rejected), and units per role and level.
- **Writing:** blocks written by type, sentences dropped for citing nothing, claims sent to the
  check, claims rejected (with the check's `why`), and the share of `show`/`compare` blocks against
  `say`.
- **Coverage:** for each concept, which of *definition, intuition, worked example, problem, recall*
  it has.
- **Size:** estimated reading time (words ÷ 200 wpm; target 5–8 minutes per concept), evidence cut
  at `MAX_EVIDENCE` (the `rest` count), and near-duplicates folded.
- **Cost:** agent calls, their wall-clock time and cache hits.

The numbers come from data `runPipeline` and `writeWeek` already hold. Collect them into a
`GenerationReport` object that both Phase 1 and this step read, so there is one source of truth.

**Add** `node scripts/pipeline-eval.ts compare <dirA> <dirB>`, which prints the metric deltas for each
concept and lists the concepts whose coverage got worse.

**Files.** `bridge/compose.ts`, `bridge/pipeline.ts`, `scripts/pipeline-eval.ts`, a new
`bridge/report.ts`.

**Acceptance.** Two runs on the same inputs with a warm cache give identical `metrics.json`. A
concept with no `intuition` passage shows it in coverage. `compare` reports a planted regression (one
concept's examples removed).

**Verify.** `npm run typecheck`, `npx vitest run tests/bridge-pipeline.test.ts` with new cases for
the report, `npm test`. Record one real baseline (e.g. MA1521 week 5) as **pending** for the owner.

### 0.2 A rubric judge

**Deliver.** `pipeline-eval judge <dir>` scores each written concept against
`tests/fixtures/corpus/RUBRIC.md`'s dimensions (`citationGrounding`, `mathNotationIntegrity`,
`missingNuance`, plus *coherence* and *pitched for a first-year student*), 0–2 each with a reason.
The judge is a model of a **different family** from the writer, given the concept's full evidence.
It writes `judge.json`; `compare` includes its scores.

**Calibrate** before trusting it. A person scores 20 concepts by hand with `corpus-check`'s
`rubric.md`. The judge must agree within one point on at least 85% of the scores, and must flag every
0 the person gave. Record the agreement in this step's checklist.

**Acceptance.** The judge runs offline from cached evidence and never touches padSync data.

### 0.3 Concept-tree evaluation

The tree is permanent. Concept ids never change, and pages, ink, cards and study records all hang off
them, so this is the riskiest prompt in the pipeline.

**Deliver.**

- **Reference trees** for 2–3 real courses (the owner's, e.g. CS1231S and MA1521), written or
  corrected by hand: `tests/fixtures/trees/<COURSE>.json`, holding labels, parents and weeks.
- `pipeline-eval tree-eval <COURSE> --runs 3`, which proposes the tree three times and reports:
  - **concept recall and precision** against the reference, with labels matched by a model and
    reviewed by hand;
  - **week accuracy**;
  - **granularity**: concepts per week and depth distribution;
  - **stability**: how far the three runs agree with each other;
  - **orphans**: concepts no unit serves after `process`.

**Acceptance.** Results recorded for each course. If recall falls below 0.85 or the runs agree on
less than 80% of concepts, the next step is to change the `concepts` recipe. Only after that does
`10-courses-and-pipeline.md` "Not done yet" drop its line about the evaluation.

### Phase 0 checklist

- [x] 0.1 Metrics and compare. `bridge/report.ts` (`GenerationReport`, `metricsOf`, `compareMetrics`);
  `scripts/pipeline-eval.ts` writes `metrics.json`, prints every call and its outcome, and has
  `compare`. Tests: `tests/bridge-report.test.ts` (coverage, leads, reading time, metrics, compare
  naming a planted regression), `tests/bridge-pipeline.test.ts` (the report of a run). Pending: a
  real baseline (e.g. MA1521 week 5) for the owner.
- [x] 0.2 Judge, built (`bridge/judge.ts`; `pipeline-eval judge`, `calibrate`; `compare` includes
  it). Tests: `tests/bridge-judge.test.ts`. Pending: the hand-scored sample of 20 concepts and the
  calibration run; until `calibrate` says trusted, read its scores as hints.
- [x] 0.3 Tree evaluation, built (`bridge/tree-eval.ts`; `pipeline-eval <COURSE> tree-eval`; the
  format in `tests/fixtures/trees/README.md`). Orphan concepts (no unit after `process`) aren't
  measured: that needs a full process run per proposal. Tests: `tests/bridge-judge.test.ts`.
  Pending: reference trees for 2–3 courses and the runs; the "Not done yet" line in
  `10-courses-and-pipeline.md` stays until they clear the bar.

---

## Phase 1 · Show the work

Principle 4: "hiding a detail needs a reason". The pipeline does more checking than anything else in
padSync, and the student sees almost none of it.

### 1.0 Every AI step, streamed and visible

Asked for on 7 December 2026: every AI step of course generation is visible as it happens, in a
modern, organised way.

**Deliver.** Each model call the pipeline makes is a card the Sources page shows live: grouped by
stage, with the model, state and time, its thinking and text as they stream, the files it was
given, what it wrote, and what code kept of it (dropped quotes, rejected claims and their reasons).
Sub-agents nest under the step that called them. Recent runs can be opened again. The design is in
`docs/developer/10-courses-and-pipeline.md`, "Watching a run".

**Files.** `bridge/steps.ts`, `bridge/padsync-bridge.ts`, `bridge/harness.ts` (card id prefix),
`bridge/pipeline.ts`, `bridge/compose.ts`, `bridge/math-pages.ts`, `bridge/book-outline.ts`,
`bridge/clips.ts`, `worker/src/api/bridge.ts`, `worker/src/api/jobs.ts`, `src/lib/run-steps.ts`,
`src/lib/course-jobs.ts`, `src/components/sources/PipelineRun.tsx`, `PipelinePanel.tsx`.

**Acceptance.** The Worker stores and serves step deltas, refuses malformed steps and other
devices' calls, and prunes steps 30 days after a run. The step log throttles, batches and turns
itself off against an older Worker. Each breakdown, write and check step reports what was kept and
why. A step's sub-agents keep distinct ids.

### 1.1 Keep the reasons

**Deliver.**

- `writeWeek` keeps each rejected claim's text and `why`, each sentence dropped for citing nothing,
  each concept left unwritten and why, and the near-duplicates folded.
- `checkUnits` keeps the drop reasons for each quote.
- `math-pages` and `book-outline` report pages shown as pictures and textbook sections skipped,
  as data rather than warning strings.
- **The report is cached with the writing**, in the same compose cache entry (a `report` field), so
  a week read from the cache shows the same report it had when written. This is a format change to
  the cache: entries without it are read with an empty report, not rewritten.
- `PipelineResult` gains `report: GenerationReport`, with an entry for each week and source, capped
  at about 40 items per week so the result stays under `PAGE_BUDGET`.

**Files.** `bridge/compose.ts`, `bridge/pipeline.ts`, `bridge/math-pages.ts`, `bridge/book-outline.ts`,
`bridge/report.ts`, `src/lib/pipeline.ts` (type).

### 1.2 "How this page was made" on the page

**Deliver.** The Reference and the Overview each start with a folded block,
`<details class="made" data-frame>`, whose summary reads something like *Made from 7 files · 3
claims rejected · 2 concepts thin*. Opened, it lists:

- for each concept, the sources used and how many were left under *More from your sources*;
- claims the check rejected, with the reason (*"says 'for all n' but the source states n ≥ 1"*);
- quotes that didn't match their file, and which file;
- maths pages shown as pictures because the two readings disagreed;
- concepts written without a check (none, by design), and concepts shown as sources only, with the
  reason.

It sits in the page's HTML, so it syncs, renders on the iPad through the bundled renderer, and needs
no new entity kind. It uses `data-frame`, so it never counts as content. It opens over the page like
every other fold (`page-taps.ts`), so nothing moves under ink.

**Trade-off.** Principle 5 (minimal) gives way to principle 4 (show the work), but the block stays
closed by default and takes one line.

**Files.** `bridge/pages.ts`; the renderer is unchanged.

### 1.3 On the Sources page

**Deliver.** The source state cell shows a dropped-quote count (*12 units · 3 quotes didn't match*),
and opening it lists the reasons. Store the reasons, capped, on the source row's
`data.processed.dropped`. Leave `recordApplied`'s six-line note as it is, for failures only.

**Files.** `src/lib/pipeline.ts` (apply), `src/lib/types.ts`, `src/components/sources/`.

**Acceptance (1.1–1.3).**

- A planted unsupported claim appears in the page's report with the check's reason.
- Rendering the same week again from the cache gives byte-identical HTML.
- A refresh preview (`planCourseRefresh`) shows no change for a page whose only difference would be
  an unchanged report.
- A fold opening on the iPad doesn't move ink.

**Verify.** `npm run typecheck`, `npx vitest run tests/bridge-pipeline.test.ts tests/pipeline.test.ts`,
`npm test`, `npm run check:ios-renderer`. Pending: one real run, with the report read on the iPad.

### Phase 1 checklist

- [x] 1.0 Every AI step streamed and visible. `npm run typecheck` ✓; `npx vitest run
  tests/run-steps.test.ts tests/worker-run-steps.test.ts tests/bridge-pipeline.test.ts` ✓ (new:
  the Worker's step store, deltas, refusals and pruning; the step log's throttling, batching and
  fallback; the stage grouping; outcomes for breakdown, write and check steps); `npx vitest run` ✓
  (195 files, 1,694 tests). Pending: a live run watched on the Sources page with a real bridge.
- [x] 1.1 Reasons kept and cached. Each concept's writing caches its `report` (uncited sentences,
  rejected claims with the check's reasons); a week re-rendered from the cache reports the same and
  renders byte for byte the same (`tests/bridge-pipeline.test.ts` "plan 1.1").
- [x] 1.2 Report on the page. Changed from the plan: the report can't sit at the page's top (content
  outside a `<section data-concept>` is dropped on import), so each concept's section ends with a
  folded *How this section was made*, and the Overview's *at a glance* has the week's. Rejected and
  uncited text is counted, not quoted: page text reaches the AI's context and search (principle 1
  over 4); the words and reasons are on the run's steps (1.0). Test: "plan 1.2".
- [x] 1.3 Dropped quotes on the Sources page. `ProcessedInfo` on the source row (units, dropped with
  reasons, maths pictures, OCR and skipped pages), shown beside the file's name
  (`SourcesView.tsx` `ProcessedNote`). Test: `tests/pipeline.test.ts` "plan 1.3".

---

## Phase 2 · Help the student understand more

### 2.1 Say what's missing

**Deliver.**

- Code works out each concept's coverage (the 0.1 data): whether it has a definition, an intuition,
  a worked example (an `example` block, or a problem with a solution) and practice.
- Where one is missing, the Reference section ends with a `data-frame` line, *Not in your sources: an
  intuition, a worked example*, followed by **where to look**:
  - units of that role on a `related` or parent concept;
  - the concept's `rest` units;
  - problems from `conceptPractice`;
  - failing those, *Ask in the Recite dialogue*.
- The model writes nothing here: the rule against invention holds.

**Trade-off.** It adds a line (principle 5), but a silent gap leaves the student wondering whether
they missed something (principle 1).

**Files.** `bridge/pages.ts`, `bridge/report.ts`. **Acceptance:** a concept with only definitions
lists the missing roles, with a pointer to a related concept's example where there is one.

### 2.2 *Your questions*, live

The questions change between runs, and regenerating a page for each one would be slow and would
rewrite printed content beside ink. So the page carries a **slot**, and the renderer fills it from the
study record at render time, the way `data-watch` links are handled now (`SectionContent.tsx`).

**Deliver.**

- `renderOverview` emits `<div class="your-questions" data-study-questions="C5.1" data-frame>`, with
  today's hint text as the fallback, so an old renderer or a page exported outside padSync still
  reads well.
- The web renderer fills it with the concept's open questions (`study-<course>-<concept>`) and marks
  each one answered once the Reference or a dialogue has closed it. A question asked on the iPad
  appears on the Mac's Overview after sync.
- The Reference section shows the same questions under *You asked*, folded, in the same way.
- The rendered slot reserves the height of its fallback and opens over the page, never pushing
  content down (principle 3, the same rule as reveals in `native-app-plan.md` §6.5).
- iPad: the bundled renderer gets the same hook (`ios/renderer`; `npm run check:ios-renderer`), with
  the study rows passed in by the native store.

**Files.** `bridge/pages.ts`, `src/components/SectionContent.tsx`, `src/lib/study.ts` (a selector),
`ios/renderer/`, the native renderer bridge.

**Cross-device check (AGENTS.md).** Add `scripts/two-device/study-questions.mjs`: device A asks a
question in a Survey dialogue, and device B's Overview shows it without a reload. Run it with
`npm run check:devices`.

### 2.3 A *For you* block, from the study record

**Deliver.**

- **Input.** `pipelineRequest` adds `study`: for each concept, the open gaps (flagging
  misconceptions) and open questions, at most 8 each and 300 characters each. It is sent only for
  concepts the student has studied.
- **A separate, small pass.** `writeForYou` (`bridge/compose.ts`) runs after the main writing, for
  each concept with open items. The model sees the concept's evidence and the open items, and writes:
  - which source to re-read for each gap (`show` ids, at most two);
  - a `pitfall` addressing a misconception, citing sources;
  - one or two `recall` questions that probe it.

  Same block types, same `checkComposed`, same verify pass. The rule about lecturer-first conventions
  applies.
- **Its own cache key**, `hash([FOR_YOU_VERSION, evidence, open items])`, kept separate from the
  shared writing's key. The main explanation never changes because a gap changed (principle 3: the
  printed content beside existing ink stays put).
- **Placement.** An `<aside class="for-you" data-personal data-frame>` at the **end** of the
  concept's Reference section, after *Problems*, so it never shifts what's above it. It carries a
  label (*For you · from your Recite dialogue on 3 Dec*) and the gap text, so it is clear why it is
  there (principle 4).
- **Refresh.** When a concept's open gaps or questions change, the device queues a low-priority
  `pages` job with `forYouOnly: true` for that week, at most once every six hours per course, and
  only while nothing else for the course is queued. The Mac re-renders from caches, writing only the
  *For you* blocks. Applying it replaces only that aside: the section's other content is
  byte-identical, so `planCourseRefresh` can apply it without a preview.
- **When it goes.** All of a concept's gaps closed means the block is removed on the next render.
  The study record keeps everything, so nothing is lost.

**Trade-off.** Principle 1 wins over principle 6: a second, personal pass costs model calls and code.
Principle 3 sets the shape: separate key, end of section, no preview needed.

**Files.** `bridge/compose.ts`, `bridge/pipeline.ts`, `bridge/pages.ts`, `src/lib/pipeline.ts`,
`src/lib/course-jobs.ts`, `src/lib/study.ts`.

**Acceptance.**

- A concept with a recorded misconception gets a *For you* pitfall that cites a source and passes the
  check.
- Closing every gap removes the block on the next render.
- The rest of the section is byte-identical across *For you* refreshes.
- A concept never studied gets no block and no model call.

**Verify.** `npx vitest run tests/bridge-pipeline.test.ts tests/pipeline.test.ts tests/study.test.ts`,
`npm test`. **Cross-device:** a gap recorded from an iPad dialogue produces the block, and the block
appears on both devices (`scripts/two-device/for-you.mjs`, with a stub agent). Pending: a live run.

### Phase 2 checklist

- [x] 2.1 Missing roles named, with where to look. `coverageOf`, `leadsFor` (`bridge/report.ts`);
  `missingLine` (`bridge/pages.ts`). Tests: "plan 2.1" and `tests/bridge-report.test.ts`.
- [x] 2.2 *Your questions* live. `src/lib/your-questions.ts`, `HtmlColumn` (`SectionContent.tsx`),
  `SectionView.tsx`, `bridge/pages.ts` `questionSlot`; the iPad renderer takes `questions` as an
  optional third argument of `padsyncRender`. Changed from the plan: no *You asked* on the
  Reference, since an empty slot there would add a hint line to every section (principle 5).
  Tests: `tests/your-questions.test.ts`; `scripts/two-device/study-questions.mjs` ✓ against a local
  Worker (question on the Mac → the iPad's slot in 0.2 s; slot height and the next line unchanged
  to the fraction of a pixel — the first run caught a 3.6 px shift from collapsing margins, fixed
  with `display: flow-root`). Pending: the native app passing study rows to `padsyncRender`
  (Swift, `BlockRenderer`), left while another session reworks `ios/`.
- [x] 2.3 *For you* block. `writeForYou`, `openItems` (`bridge/compose.ts`), `forYouBlock`
  (`bridge/pages.ts`), `onlyPersonal` and the `personal` plan action (`src/lib/pipeline.ts`),
  `src/lib/for-you.ts` (what's sent; `staleWeeks`; `maybeRefreshForYou`, called when a study record
  is applied). Tests: `tests/bridge-pipeline.test.ts` (block written, checked — a wrong sentence
  rejected and absent — and last in its section; cached apart, so a changed gap rewrites only the
  block and the page outside it is byte-identical); `tests/pipeline.test.ts` (a For-you-only change
  applies without a preview; any other change still waits; what's sent; stale weeks). Pending: a
  live run with a real model, and the two-device check (it needs the harness to play the bridge for
  a study-record job and then a pages job).

---

## Phase 3 · Pages sooner

### 3.1 Urgent weeks first, delivered as they're ready

The Worker returns files only at the end of a job. So instead of streaming, a run is **chained**:
each job returns its most urgent weeks, and the device queues the rest straight away.

**Deliver.**

- `pipelineRequest` sends `urgency`: the weeks ordered by the next lecture, then the next exam.
  `priority.ts` and the course's `assessments` and `weeks` already have the dates.
- `runPipeline` writes weeks in that order rather than ascending. It stops after a **time budget**
  (default 8 minutes of writing) as well as the size budget, and returns the rest in
  `deferredWeeks`.
- `src/lib/course-jobs.ts`: when a result has `deferredWeeks`, it queues a `pages` job for them at
  once (today the student has to press **Render weeks …**), up to a chain of 10 jobs. It shows *Week
  6 ready · weeks 7–9 being written*.
- Processing order: within `process`, files whose breakdown is cached go first (they're free). Then
  come files whose path names the upcoming lecture's week (`Week 6`, `L11`, `lec_week06`), then the
  rest.

**Acceptance.** With a stub agent, an urgency order of `[6, 7, 3]` returns week 6 first. A run over
the time budget returns its finished weeks and chains the rest, and the chain finishes every week
exactly once. Cancelling stops the chain.

### 3.2 Plain pages first, for new weeks

**Deliver.** For a week with **no notebook yet** (or no ink on any of its sections), the first job
returns the plain page at once (`commentary: false`: sources as they are, no model). The chained job
then returns the written page.

Weeks that already have ink are skipped. Swapping a plain page for a written one would change the
printed content beside the ink, and principle 3 outranks speed there.

**Acceptance.** A new week's notebook appears within one short job. The written version replaces it
without a refresh preview (there is no ink). A week with ink gets only the written page.

### 3.3 Write a week's concepts in parallel

**Deliver.** `writeWeek` runs its batches through a pool (default 2, setting
`pipeline.writers` in `bridge.json`, capped at 4), then runs the check once over everything. Order
and caching are unchanged. The pipeline estimate (`src/lib/pipeline-estimate.ts`) divides minutes by
the pool size.

**Acceptance.** Same output byte for byte with pool sizes 1 and 3. A failed batch still leaves the
others written. Cancelling stops new batches and waits for running ones (the PS-033 pattern).

### 3.4 Upgrade gently when the prompt changes

**Deliver.**

- Keep a cache entry written under an older `COMPOSE_VERSION`, but mark it **stale** instead of
  missing it.
- A `pages` run uses stale writing for any week outside its first-urgency budget, rewriting only the
  urgent ones. Later chained jobs upgrade the rest in urgency order.
- A stale entry is used only if it passed its own check when written, which every cached entry did.
- The report (1.1) notes *written with an earlier recipe*.

**Acceptance.** After a version bump, a run rewrites only the urgent week. The other weeks render from
stale entries with identical HTML apart from the report line. A chain upgrades them all.

**Verify (3.1–3.4).** `npm run typecheck`, `npx vitest run tests/bridge-pipeline.test.ts
tests/pipeline.test.ts tests/pipeline-estimate.test.ts`, `npm test`. Pending: time a real course from
**Process** to the first usable page, before and after; record both.

### Phase 3 checklist

- [x] 3.1 Urgency order, time budget and chained jobs. `src/lib/urgency.ts`; `urgencyOrder`,
  `WRITE_BUDGET_MS`, `budgetMs` (`bridge/pipeline.ts`); cache-only writing past the budget
  (`writeWeek`, `writeForYou`, `readableClips`); `chainedWeeks`, `MAX_CHAIN` (20, not 10: a
  13-week course upgraded after a recipe change needs more). Not done: ordering *files* by the
  upcoming week in `process` (the urgency of a file isn't known before its breakdown; the weeks are
  what's ordered). Tests: `tests/bridge-pipeline.test.ts` "plan 3.1", `tests/course-jobs.test.ts`,
  `tests/bridge-report.test.ts` "urgency".
- [x] 3.2 Plain pages first for new weeks. `plainFirst`, `inkWeeks`, `writeNext`;
  `weeksWithInk` (`src/lib/pipeline.ts`). Test: "plan 3.2".
- [x] 3.3 Parallel writing. `WRITERS`/`MAX_WRITERS`, `sources.writers` in `bridge.json` (not a
  new `pipeline` key); the estimate divides writing time by it. Test: `tests/bridge-writers.test.ts`
  (three batches at once; byte-identical to one at a time with the slowest batch finishing last).
- [x] 3.4 Stale-while-rewriting on version bumps. `compose/any/` entries keyed by evidence alone;
  read only past the budget; `staleWeeks` and `stale` on the concept report. Test: "plan 3.4".
  Pending (all of Phase 3): timing a real course from Process to the first usable page.

---

## Phase 4 · Learn from what happens next

### 4.1 Which pages aren't working

**Deliver.** For each concept, put three things side by side:

- gaps opened in its **Recite** dialogues;
- the recall of its cards seven days after the student first studied it;
- *Check yourself* answers revealed without an attempt, where the attempt gate records it.

Concepts that score poorly on these show in **Sources → Study pages** as *Pages to improve*, with
their report (1.1). **Rewrite this concept** queues a `pages` job that re-runs the writing with the
signal as a note: *students who read this still confused X with Y*. It still writes only from
sources, and it still passes the check.

**Acceptance.** A seeded course with repeated gaps on one concept lists it. The rewrite changes only
that concept's section (other sections byte-identical).

### 4.2 Feed the evaluation

**Deliver.** `pipeline-eval` can import an anonymised export of 4.1's signal (concept ids and counts
only) as a weight in `compare`, so prompt changes are judged most on the concepts students struggled
with.

### Phase 4 checklist

- [x] 4.1 Pages to improve, and rewriting one. `src/lib/struggle.ts`; `writingNotes` on the course;
  `notes` in `pipeline.json` into the concept's evidence (`reader_feedback`); the panel in
  `PipelinePanel.tsx`. Changed from the plan: *Check yourself* answers revealed without an attempt
  aren't counted (nothing records them on Reference pages). Tests: `tests/struggle.test.ts`; "plan
  4.1" in `tests/bridge-pipeline.test.ts` (only the noted concept is written again; the other
  section is byte-identical). Pending: a live rewrite with a real model.
- [x] 4.2 The signal in the evaluation. `exportSignal`; `compare --weights`. Tests:
  `tests/struggle.test.ts` (ids and numbers only), `tests/bridge-report.test.ts`.

---

## Throughout

- **Docs.** Each step updates `docs/developer/10-courses-and-pipeline.md` (and `11-studying.md` for
  2.2, 2.3 and 4.1), and `terms.json` for new terms (*generation report*, *For you block*,
  *urgency*).
- **Data ordering.** No step adds an entity kind. New fields on `source`, `study` or folder rows are
  optional, and readers ignore what they don't know. If one does need a new kind, the Worker ships
  first (`12-testing-and-operations.md`).
- **The iPad.** Every page change goes through `npm run check:ios-renderer`. Anything that reads the
  study record on a page is checked on two signed-in devices against a local Worker
  (`npm run check:devices`), not in guest mode.
- **Commit messages** say which principle won where a step trades one against another.
