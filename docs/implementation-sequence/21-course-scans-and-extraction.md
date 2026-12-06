# 21 · Course scans and extraction

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step fixes correctness, transport-size, slide-ordering, and startup-performance bugs in the course source scanner (`bridge/sources.ts` + `src/lib/sources.ts` + `src/lib/course-jobs.ts`) and the Python Office extractor (`bridge/extract.py` + `bridge/pipeline.ts`).

- **Builds on**: [20 · Renderer and offline asset builds](20-renderer-and-offline-asset-builds.md).
- **Depended on by**: [22 · Pipeline cache and cancellation](22-pipeline-cache-and-cancellation.md) (which builds on `runExtract` process-group cancellation in `bridge/pipeline.ts`, so keep `PS-100`'s batched Office extraction cleanly wired through `runExtract` and `AbortSignal`).
- **Cross-cutting invariants & pitfalls**:
  - **Erasable TypeScript only** in `bridge/*.ts`: the Mac bridge runs directly under Node's type stripping (`node bridge/padsync-bridge.ts`), so never use `enum`, `namespace`, or parameter properties in `bridge/`.
  - **Backward compatibility during rollout**: older Mac bridges may still return `ScanReport` in `job.output` without new completeness fields, and older web clients may still read `done.output`. Keep `version: 1` additive and support reading structured scan reports from both `done.files` (new) and `done.output` (legacy).
  - **Slide numbering consistency**: PowerPoint slide citations (`p. N`), extracted text (`pages[N - 1]`), figure counts (`figures[N - 1]`), and figure crops (`extract.py figure <file.pptx> <N> <out.jpg>`) must all use the exact same 1-based presentation slide order from `ppt/presentation.xml`.

## Key Files & References

- [bridge/sources.ts](../../bridge/sources.ts) — `scanCourse`, `ScanReport`, `MAX_FILES`, `classify`
- [src/lib/sources.ts](../../src/lib/sources.ts) — `ScanReport`, `parseScan`, `reconcile`, `saveScan`
- [src/lib/course-jobs.ts](../../src/lib/course-jobs.ts) — `finish` (line 306) consuming `sources` and `pipeline` job outputs
- [bridge/lib.ts](../../bridge/lib.ts) — `BridgeApi.update` (line 1201), `MAX_OUTPUT`
- [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts) — `handleSourcesJob` (line 278)
- [bridge/extract.py](../../bridge/extract.py) — `office_pages`, `slide_pictures`, `pptx_figures`, `pptx_figure`, `main`
- [bridge/pipeline.ts](../../bridge/pipeline.ts) — `runExtract` (line 549), `extractPages` (line 570), `runPipeline` (`textOf`, `pagesOf`)
- [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) — `MAX_OUTPUT`, `result_files` / `jobUpdateSchema` limits
- [tests/bridge-sources.test.ts](../../tests/bridge-sources.test.ts) — existing `scanCourse` tests
- [tests/sources.test.ts](../../tests/sources.test.ts) — existing `reconcile` tests
- [tests/bridge-pipeline.test.ts](../../tests/bridge-pipeline.test.ts) — existing pipeline and extraction tests
- [tests/course-jobs.test.ts](../../tests/course-jobs.test.ts) — existing client-side course job completion tests
- [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md) — course source scanning and reconciliation design
- [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md) — course pipeline extraction and breakdown design

---

## PS-031 · Partial scans mark existing files as deleted

**High · Confirmed · Course source inventory** — Primary: [bridge/sources.ts](../../bridge/sources.ts) (near line 101)

### Problem & Root Cause
- In `bridge/sources.ts` (lines 100–123), `scanCourse` walks the course directory:
  ```ts
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    ...
    if (report.files.length >= MAX_FILES) {
      report.skipped.push(`${path} (over ${MAX_FILES} files)`);
      continue;
    }
    try { ... } catch (err) {
      report.skipped.push(`${path} (${(err as Error).message})`);
    }
  };
  ```
- Three partial-scan failures silently drop paths from `report.files` while still returning `found: true`:
  1. **Unreadable directory**: `readdir(dir).catch(() => [])` swallows `EACCES`/`EPERM`/`EIO` completely — not even recording the directory in `skipped`!
  2. **File limit exceeded (`MAX_FILES = 1000`)**: files past the 1,000-file cap are omitted from `report.files`.
  3. **Unreadable individual file**: `lstat`/`sha256` errors push to `report.skipped` and omit the file from `report.files`.
- On the client, `reconcile` in `src/lib/sources.ts` (lines 111, 126–130) marks **every** existing `SourceEntity` not present in `seen` as `state: "deleted"`.
- **Impact**: A transient permission denial, an iCloud/macOS TCC prompt refusal, or a folder exceeding 1,000 files marks existing indexed course files as deleted, removing them from processing.

### Affected Callers & Edge Cases
- `bridge/sources.ts` (`scanCourse`) → `bridge/padsync-bridge.ts` (`handleSourcesJob`) and `bridge/doctor.ts` → `src/lib/sources.ts` (`reconcile`, `saveScan`) → `src/lib/course-jobs.ts` (`finish`).
- Edge cases:
  - **Root folder itself unreadable** (`EACCES` on `base` during `readdir(base)`): `unreadableDirs` contains `""` (representing the root), so **no** existing file anywhere in the course may be marked deleted.
  - **One subdirectory unreadable** (e.g., `lectures/week5` fails `readdir`): files in `tutorials/` that were genuinely deleted SHOULD still be marked deleted, while files with `path.startsWith("lectures/week5/")` MUST survive untouched!
  - **Hit `MAX_FILES` (`truncated: true`)**: enumeration did not cover the entire tree (and files omitted past the cap could be in any directory), so **no** unseen existing file may be marked deleted.
  - **Single unreadable file** (e.g., `lectures/locked.pdf` fails `sha256`): that exact path is in `unreadableFiles`, so `reconcile` must preserve its existing `SourceEntity` rather than marking it deleted.
  - **Move detection (`fresh` vs `missing`)**: do not treat a preserved/uncovered existing file as a "missing" move candidate either — keep it out of `missing`!
  - **Legacy bridges**: older `ScanReport`s omit the new fields; treat `complete === undefined` as complete unless `skipped.length > 0` indicates truncation/errors, or keep backward-compatible defaults.

### Implementation Plan
1. **Extend `ScanReport` in both `bridge/sources.ts` and `src/lib/sources.ts`** (additive optional fields on `version: 1`):
   - `complete?: boolean` (`true` iff no `unreadableDirs`, no `unreadableFiles`, and `!truncated`)
   - `truncated?: boolean` (`true` when `MAX_FILES` was reached)
   - `unreadableDirs?: string[]` (POSIX relative directory prefixes, `""` for root)
   - `unreadableFiles?: string[]` (POSIX relative file paths whose `lstat`/`sha256` failed)
2. **Record omissions accurately in `bridge/sources.ts` (`scanCourse`)**:
   - Replace `.catch(() => [])` on `readdir(dir, { withFileTypes: true })` with `try / catch`: on failure, compute `rel = relative(base, dir).split(sep).join("/")`, push `rel` to `unreadableDirs`, push `${rel || "."} (${(err as Error).message})` to `report.skipped`, and return.
   - When `report.files.length >= MAX_FILES`, set `truncated = true` (and avoid unbounded `report.skipped` growth if a folder has 50,000 files — record a bounded count or summary after a cap so `skipped` itself cannot blow up JSON size!).
   - When `lstat`/`sha256` fails on a file, push `path` to `unreadableFiles` in addition to `report.skipped`.
   - Set `report.complete = !truncated && unreadableDirs.length === 0 && unreadableFiles.length === 0`.
3. **Guard deletion inference in `src/lib/sources.ts` (`reconcile`)**:
   - Helper `isCovered(path: string, scan: ScanReport): boolean`:
     - Returns `false` if `scan.truncated` is true.
     - Returns `false` if `scan.unreadableDirs?.some(d => d === "" || path === d || path.startsWith(d + "/"))`.
     - Returns `false` if `scan.unreadableFiles?.includes(path)`.
     - Otherwise `true`.
   - In `reconcile`, only include an unseen `s` in `missing` (for move matching and deletion) when `isCovered(s.data.path, scan)` is `true`.
4. **Surface partial-scan warning in `src/lib/course-jobs.ts`**:
   - When `scan.complete === false`, mention in `scanLast` / notice that the scan was partial so deletions were skipped for uncovered paths.

### Verification & Regression Tests
- Add tests in `tests/bridge-sources.test.ts`:
  - `chmod(dir, 0o000)` on a subdirectory (restoring permissions in `finally`): verify `report.complete === false`, `report.unreadableDirs` includes the subdir, and `report.skipped` names it.
  - Exceed `MAX_FILES` (1,001+ files): verify `report.truncated === true` and `report.complete === false`.
- Add tests in `tests/sources.test.ts`:
  - Index files in `a/1.pdf` and `b/2.pdf`, then reconcile against a scan with `unreadableDirs: ["a"]` and `files: []`: verify `a/1.pdf` survives while `b/2.pdf` is marked deleted.
  - Reconcile against a scan with `truncated: true`: verify all unseen existing entries survive.
  - Reconcile against a scan with `unreadableFiles: ["a/1.pdf"]`: verify `a/1.pdf` survives.
- Run: `npx vitest run tests/bridge-sources.test.ts tests/sources.test.ts`

---

## PS-032 · Large source scans return truncated JSON with a successful job status

**Medium · Confirmed · Bridge job transport** — Primary: [bridge/lib.ts](../../bridge/lib.ts) (near line 1202)

### Problem & Root Cause
- `bridge/sources.ts` allows up to `MAX_FILES = 1000` files per course. Each `ScannedFile` includes a 64-char SHA-256 hex string plus `path`, `size`, `mtime`, and `class` (~180–250 bytes per entry). With long nested folder/file names, a 1,000-file `ScanReport` easily serializes to 210,000–250,000+ characters.
- In `bridge/padsync-bridge.ts` (line 298), `handleSourcesJob` sends the entire JSON string in `output`:
  ```ts
  await api.update(job.id, { output: JSON.stringify(report), status: "done" });
  ```
- In `bridge/lib.ts` (line 1202), `BridgeApi.update` silently slices `u.output` to `MAX_OUTPUT` (`200_000` chars) before posting:
  ```ts
  ...(u.output === undefined ? {} : { output: u.output.slice(0, MAX_OUTPUT).replace(/[\uD800-\uDBFF]$/, "") })
  ```
- The Worker marks the job `status: "done"` with truncated, invalid JSON in `output`. On the client, `src/lib/course-jobs.ts` (lines 317–318) calls `parseScan(done.output)`, gets `null`, throws `"The Mac's scan couldn't be read."`, and drops the job without applying the scan.
- **Impact**: "Update sources" permanently fails on valid, supported (<1,000 file) courses with long filenames, and retrying reproduces the exact same silent truncation.

### Affected Callers & Edge Cases
- `bridge/padsync-bridge.ts` (`handleSourcesJob`) → `bridge/lib.ts` (`BridgeApi.update`) → `worker/src/api/jobs.ts` (`update` + `result_files` schema limits, currently 2 MB total via `src/lib/bundle.ts` `fileBytes`) → `src/lib/course-jobs.ts` (`finish`) → `src/lib/sources.ts` (`parseScan`).
- Note how `pipeline` jobs already solve this (`bridge/padsync-bridge.ts` line 454): they send a short human-readable summary in `output` and the structured JSON payload in `files: [{ path: "result.json", mime: "application/json", text: JSON.stringify(result) }]` (up to 2 MB!).
- Edge cases:
  - **Backward compatibility**: older web clients might still read `done.output`, and older bridges might still put JSON in `done.output` without `resultFiles`.
  - **Overflow detection**: even a 2 MB `JobFile` has a ceiling (`MAX_BUNDLE_BYTES` / worker `files` limit). Check the serialized size **before** calling `api.update(..., { status: "done" })`; if it still exceeds the transport limit, fail the job explicitly with `status: "error"` and a clear message rather than sending truncated JSON as `status: "done"`.
  - **Server `get` vs `list` for `resultFiles`**: `worker/src/api/jobs.ts` `toJob(r, withContent)` only includes `text`/`base64` on `GET /api/jobs/:id` (`withContent = true`), not on `list` — check how `src/lib/course-jobs.ts` fetches `done` (`getJob(id)` already fetches `GET /api/jobs/:id`, same as `pipeline` jobs!).

### Implementation Plan
1. **Transport `ScanReport` in `files` (like `pipeline`'s `result.json`) in `bridge/padsync-bridge.ts` (`handleSourcesJob`)**:
   - Serialize `const json = JSON.stringify(report)`.
   - Send `files: [{ path: "scan.json", mime: "application/json", text: json }]`.
   - For `output`: if `json.length <= MAX_OUTPUT`, optionally continue sending `output: json` for seamless compatibility with older clients; if `json.length > MAX_OUTPUT`, send a short human-readable summary in `output` (never truncated JSON!) so `scan.json` carries the full report.
   - Before calling `api.update(..., { status: "done" })`, verify the file payload fits within the Worker's `files` byte budget (check `fileBytes` / `MAX_BUNDLE_BYTES` — 2 MB); if it exceeds the budget, fail explicitly with `status: "error", error: "Course scan report exceeds the transport size limit; reduce folder depth or split the course."`.
2. **Update `parseScan` in `src/lib/sources.ts` and its caller in `src/lib/course-jobs.ts`**:
   - Allow `parseScan` (or a new `parseScanJob(job: Pick<ServerJob, "output" | "resultFiles">)`) to read `resultFiles.find(f => f.path === "scan.json")?.text` first, falling back to `job.output` for legacy bridges.
3. **Guard against accidental silent truncation of structured outputs**:
   - In `bridge/padsync-bridge.ts`, ensure `handleSourcesJob` never relies on `BridgeApi.update`'s silent `slice(0, MAX_OUTPUT)` for JSON payloads.

### Verification & Regression Tests
- Add a fixture test in `tests/course-jobs.test.ts` and `tests/bridge-sources.test.ts` (or `tests/bridge-lib.test.ts`):
  - Build a 1,000-file `ScanReport` with long paths whose JSON exceeds 200,000 chars (~232 KB).
  - Verify `handleSourcesJob` (or the report serializer) delivers the complete `scan.json` file with `status: "done"` and `parseScanJob` reconciles all 1,000 files without truncation.
  - Verify legacy `done.output`-only reports still parse via `parseScanJob`.
  - Verify an oversized report exceeding the file transport limit produces `status: "error"` instead of truncated JSON with `status: "done"`.
- Run: `npx vitest run tests/course-jobs.test.ts tests/bridge-sources.test.ts tests/sources.test.ts`

---

## PS-037 · Reordering slides breaks extracted lesson order and slide citations

**Medium · Confirmed · PowerPoint extraction** — Primary: [bridge/extract.py](../../bridge/extract.py) (near line 27)

### Problem & Root Cause
- In `bridge/extract.py` (lines 25–36 and 173–175):
  ```python
  def office_pages(path, inner):
      with zipfile.ZipFile(path) as z:
          names = sorted((n for n in z.namelist() if re.match(inner, n)), key=lambda n: [int(d) if d.isdigit() else d for d in re.split(r"(\d+)", n)])
  ```
  and for figures (lines 91–104):
  ```python
  def slide_pictures(z, n):
      rels = f"ppt/slides/_rels/slide{n}.xml.rels"
  ```
- PowerPoint stores slide files as `ppt/slides/slide1.xml`, `slide2.xml`, etc., named by creation order, **not** presentation order. When a lecturer reorders slides (or deletes/orphans a slide), the visible deck order is defined exclusively by `<p:sldIdLst>` in `ppt/presentation.xml` mapped via `r:id` through `ppt/_rels/presentation.xml.rels`.
- Because `extract.py` sorts `ppt/slides/slide\d+.xml` numerically and looks up `slide{n}.xml.rels` by 1-based index `n`:
  1. Reordered slides are extracted in the wrong sequence, shifting every downstream lesson citation (`p. N`).
  2. Unreferenced/orphaned `slide*.xml` files inside the zip are erroneously extracted.
  3. `pptx_figures` and `pptx_figure(path, n, out)` read `slide{n}.xml.rels` instead of the `n`-th presentation slide's actual `.rels` file, attaching the wrong slide's image!

### Affected Callers & Edge Cases
- `bridge/extract.py` (`pptx_pages`, `pptx_figures`, `pptx_figure`) called from `bridge/pipeline.ts` (`extractPages`, `renderFigure`).
- Edge cases:
  - **XML namespaces**: `ppt/presentation.xml` uses PresentationML (`http://schemas.openxmlformats.org/presentationml/2006/main`) and Relationships (`http://schemas.openxmlformats.org/officeDocument/2006/relationships`). Use `xml.etree.ElementTree` (stdlib) and match local tag/attribute names (`sldId`, `id` attribute in the relationships namespace, or `tag.endswith("}sldId")`) so namespace prefix variations (`p:`, `r:`, default namespace) always parse cleanly.
  - **Relative `Target` paths in `presentation.xml.rels`**: targets may be `"slides/slide2.xml"`, `"/ppt/slides/slide2.xml"`, or `"../ppt/slides/slide2.xml"`. Normalize with `posixpath.normpath` relative to `"ppt/"` (stripping any leading `"/"`).
  - **Slide-level `.rels` path**: for a resolved slide path like `"ppt/slides/slide7.xml"`, its relationships file is `"ppt/slides/_rels/slide7.xml.rels"` (`posixpath.dirname(slide_path) + "/_rels/" + posixpath.basename(slide_path) + ".rels"`), **not** `slide{n}.xml.rels`.
  - **Slide picture `Target` normalization**: in `slide_pictures`, normalize `Target` relative to `posixpath.dirname(slide_path)` (e.g., `../media/image1.png` → `ppt/media/image1.png`) using `posixpath.normpath` instead of `t.replace("../", "")`.
  - **Malformed/minimal PPTX without `presentation.xml`**: fall back gracefully to the sorted `ppt/slides/slide\d+.xml` list only when `ppt/presentation.xml` or `ppt/_rels/presentation.xml.rels` is absent.
  - **Out-of-bounds `n` in `pptx_figure`**: raise `SystemExit(f"slide {n} out of range")` cleanly.

### Implementation Plan
1. Add a shared helper `pptx_slide_paths(z: zipfile.ZipFile) -> list[str]` in `bridge/extract.py`:
   - Parse `ppt/presentation.xml` and `ppt/_rels/presentation.xml.rels` with `xml.etree.ElementTree`.
   - Build `rel_map: dict[str, str]` from `Relationship[@Id]` → normalized zip path under `ppt/`.
   - Walk `<sldId>` elements inside `<sldIdLst>` in document order, resolving each `r:id` through `rel_map`, keeping only paths present in `z.namelist()`.
   - Fall back to numeric filename sort only if `presentation.xml` or its `.rels` is missing.
2. Refactor text extraction (`extract_xml_text(xml_bytes)`) so both `docx` (`word/document.xml`) and `pptx` (`pptx_slide_paths(z)`) use it.
3. Refactor `slide_pictures(z, slide_path)` to accept the resolved `slide_path` (e.g. `"ppt/slides/slide2.xml"`), derive its `_rels` path via `posixpath`, and resolve media targets via `posixpath.normpath`.
4. Update `pptx_figures(path)` and `pptx_figure(path, n, out)` to resolve `slide_paths = pptx_slide_paths(z)` and index `slide_paths[n - 1]` so text, figure counts, and figure crops all share the exact same slide mapping.

### Verification & Regression Tests
- Add a test in `tests/bridge-pipeline.test.ts` (or a dedicated Python/Vitest fixture test) constructing a real `.pptx` zip where:
  - `ppt/presentation.xml` orders `rId2` (`slides/slide2.xml`) before `rId1` (`slides/slide1.xml`), and omits an unreferenced `slides/slide3.xml`.
  - `slide2.xml` has a picture (`media/pic2.png`) and `slide1.xml` has a different picture (`media/pic1.png`).
- Run `extract.py` (text + `figure <pptx> 1 <out>` + `figure <pptx> 2 <out>`) and assert:
  - `pages` has length 2: `[slide2_text, slide1_text]` (unreferenced `slide3.xml` excluded).
  - `figures` aligns with `[slide2_pic_count, slide1_pic_count]`.
  - `figure <pptx> 1` extracts `pic2.png`, and `figure <pptx> 2` extracts `pic1.png`.

---

## PS-100 · Office extraction starts a separate process for each slide deck

**Medium · Confirmed · Course extraction performance** — Primary: [bridge/pipeline.ts](../../bridge/pipeline.ts) (near line 506; currently lines 549–585)

### Problem & Root Cause
- In `bridge/pipeline.ts`, `extractPages(file, uvBin, signal)` (lines 570–585) invokes `runExtract([file], uvBin, signal)` (lines 549–568), spawning `uv run --no-project --quiet --python 3.12 --with ... python extract.py <file>` once per `.pptx`/`.docx` file.
- In `runPipeline` (`bridge/pipeline.ts` lines 872–889, 919–948, 991–1005), both `req.step === "concepts"` (which outlines all `admin` and `readable`/`problem` files) and `req.step === "process"` (which processes all `todo` files) call `textOf(s, file)` → `deps.extract(file)` one file at a time.
- **Evidence**: Paired local benchmark on 12 synthetic 60-slide decks: 477.74 ms median with one process per file vs 47.89 ms using one Python process (~10x faster), with identical page text and figure lists.
- **Impact**: Refreshing a course with multiple `.pptx`/`.docx` decks pays repeated `uv` + Python startup overhead before materials become available.

### Affected Callers & Edge Cases
- `bridge/pipeline.ts` (`extractPages`, `extractOfficeBatch`, `runPipeline`, `PipelineDeps`) and `bridge/padsync-bridge.ts` (wires `deps.extract` at line 432).
- **Important**: `PS-035` in Step 22 hardens `runExtract` process-group termination on cancellation/timeout. Make sure the batched Office invocation goes through `runExtract` so it automatically inherits process-group cleanup, `EXTRACT_TIMEOUT_MS`, and `AbortSignal` cancellation!
- Edge cases:
  - **Per-file failure isolation**: if 1 of 12 `.pptx` files is corrupt (`zipfile.BadZipFile` or unreadable XML), the batch must NOT abort the other 11 files; `extract.py` must catch exceptions per file and return `{ ok: false, error: "..." }` for that file while returning `{ ok: true, pages, figures }` for the rest.
  - **Bounded batch size & argv limits**: chunk batches (e.g., max 20–32 files per invocation or pass file paths via stdin as JSON lines) to avoid OS `ARG_MAX` limits and keep per-batch timeout bounded.
  - **Cache hits**: only include uncached Office files (those missing `.padsync/text/<fingerprint>.json`) in the batch; already-cached files are read from disk without spawning Python.
  - **Custom `deps.extract` in tests**: `PipelineDeps` has `extract: (file: string) => Promise<string[] | Extracted>`. Add an optional `extractBatch?: (files: string[]) => Promise<Map<string, { ok: true; data: Extracted } | { ok: false; error: string }>>` on `PipelineDeps` (wired in `bridge/padsync-bridge.ts`) so existing unit tests injecting a mock `deps.extract` continue working unchanged, while production uses batched extraction!
  - **PDFs stay single-file**: PDFs may trigger heavy OCR (`ocrmac`) and should not be grouped into an Office batch.

### Implementation Plan
1. **Add a `batch-office` subcommand to `bridge/extract.py`**:
   - Accept `extract.py batch-office` reading a JSON array of file paths from `sys.stdin` (or file paths as `argv[2:]`), validating each extension is `.pptx` or `.docx`.
   - For each path, wrap extraction in `try / except Exception as e` and emit `{ "path": p, "ok": true, "pages": ..., "figures": ... }` or `{ "path": p, "ok": false, "error": str(e) }` in a JSON array on stdout.
2. **Add `extractOfficeBatch` in `bridge/pipeline.ts`**:
   - Calls `runExtract(["batch-office", ...chunk], uvBin, signal)` (in bounded chunks, e.g., 24 files per batch), parses the JSON results, applies `cleanText` to each file's `pages`, and returns per-file success/error entries.
3. **Prefetch uncached Office files in `runPipeline`** (`bridge/pipeline.ts`):
   - In `req.step === "concepts"` and `req.step === "process"`, when `deps.extractBatch` is provided, collect uncached `.pptx`/`.docx` files (after verifying `fileOf(s)` fingerprint/path safety), run `deps.extractBatch` once per bounded chunk, write successful results to `.padsync/text/<fingerprint>.json`, and store per-file errors so the main loop reports the exact same per-file warning/failure behavior as single-file extraction.
   - Respect `aborted()` before and after each batch.
4. **Wire `extractBatch` in `bridge/padsync-bridge.ts`** alongside `extract` (around line 432).

### Verification & Regression Tests
- Add tests in `tests/bridge-pipeline.test.ts`:
  - Mixed course with multiple `.pptx` and `.docx` files including one corrupt `.pptx`: verify `extractOfficeBatch` returns identical `pages` and `figures` to single-file `extractPages` for all valid files and isolates the corrupt file's error without failing the rest.
  - Verify aborting `signal` cancels the batch cleanly.
  - Benchmark with the pinned production `uv` environment (`PY_PACKAGES`) on 12 synthetic decks before and after, recording median runtime and confirming identical output.

---

## Step-Wide Verification Gate

Run before marking Step 21 complete:
```bash
npm run typecheck
npx vitest run tests/bridge-sources.test.ts tests/sources.test.ts tests/course-jobs.test.ts tests/bridge-pipeline.test.ts tests/bridge-lib.test.ts
npm test
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/bridge-sources.test.ts tests/sources.test.ts tests/course-jobs.test.ts tests/bridge-pipeline.test.ts tests/bridge-lib.test.ts tests/bridge-extract.test.ts` ✓ (103 tests); `npm test` ✓ (143 files, 1,355 tests); `npm run lint` ✓.

- [x] PS-031 — Fixed. `scanCourse` (`bridge/sources.ts`) records what it couldn't see instead of dropping it: an unreadable folder goes in `unreadableDirs` (`""` for the course folder) and `skipped`, a file whose `lstat`/hash failed in `unreadableFiles`, the file limit sets `truncated`; `complete` is true only without any of those. `skipped` keeps at most `MAX_SKIPPED` (50) lines, then "and N more". `reconcile` (`src/lib/sources.ts`) only treats an unseen file as missing (deleted, or the origin of a move) when `isCovered` says the scan looked there; older bridges' reports without these fields are read from their `skipped` lines ("(over N files)" → truncated, other lines → unreadable files). The Sources page line says "partial scan: files it couldn't see weren't marked gone" (`src/lib/course-jobs.ts`). Tests: a `chmod 000` subfolder and file are reported, partial, and the next scan after restoring is complete; the file limit sets `truncated`; 1,120 files → 51 skipped lines; reconcile keeps files under an unreadable folder but deletes elsewhere, deletes nothing for an unreadable course folder or a truncated scan, keeps an unreadable file and doesn't take it as a move, and reads a legacy skipped list the same way ✓.
- [x] PS-032 — Fixed. `handleSourcesJob` (`bridge/padsync-bridge.ts`) sends `scanUpdate(report, MAX_OUTPUT)`: the whole report as the job file `scan.json`; the output is the JSON only when it fits in `MAX_OUTPUT` (for older padSync), otherwise one line ("1000 file(s): see scan.json"). A report over the Worker's 2 MB result-file budget (`MAX_SCAN_BYTES`, measured like `fileBytes`) fails the job with a message instead of finishing with cut JSON. `parseScanJob` reads `scan.json` first, then the output (older bridges); `finish` uses it (`getJob` already fetches the job with its files). Tests: a 1,000-file report of more than 200,000 characters goes back whole within the budget and parses with all 1,000 files; a small one keeps its JSON in the output and an output-only report still parses; an oversized one throws; and through `pollCourseJobs`, a 1,000-file `scan.json` with a line as the output creates 1,000 sources and notes the partial scan ✓.
- [x] PS-037 — Fixed. `bridge/extract.py` takes a deck's slides from `<p:sldIdLst>` in `ppt/presentation.xml` through `ppt/_rels/presentation.xml.rels` (ElementTree, matching local names; targets resolved with `posixpath` relative to `ppt/` or from the root), leaving out slides the deck no longer shows, and falls back to the slide files' numbers only without those parts. Text, figure counts (`slide_pictures` now takes a slide's path, reads its own `_rels`, resolves media targets properly, skips external links) and `figure <pptx> <n>` (with "slide n out of range") all use that list. Tests (`tests/bridge-extract.test.ts`, a real deck built with Python's zipfile whose slide2.xml is shown first and slide3.xml is orphaned): pages are `[slide2, slide1]` with one picture each; a deck without presentation.xml reads 1, 2, 10; with uv, `figure 1` crops slide2's 60×120 picture, `figure 2` slide1's 100×50 one, and `figure 3` is out of range ✓.
- [x] PS-100 — Fixed. `extract.py batch-office <files>` reads PowerPoint and Word files in one process and answers per file (`ok` with pages and figures, or the error), so a corrupt file doesn't stop the rest. `extractOfficeBatch` (`bridge/pipeline.ts`) runs it through `runExtract` (so the timeout and the abort signal apply) `OFFICE_BATCH` (24) files at a time and cleans the text like `extractPages`; a batch that fails as a whole reports each of its files. `PipelineDeps.extractBatch` (wired in `padsync-bridge.ts`) is used by `runPipeline` before the concepts step reads admin and outline files and before the process step reads sources without a cached breakdown: uncached decks and documents are read together and their text cached, and a file the batch couldn't read is left to `extract`, so it fails exactly as before. Tests: the batch's pages and figures equal single-file extraction for a deck, a document and an old deck, with the broken one isolated; an aborted signal cancels; through `runPipeline`, four Office files go in one batch, only the admin text file and the broken deck go through `extract`, the warning is the same, and a second run batches only the uncached broken deck; a stand-in `uv` shows 51 files take 3 processes ✓. Benchmark (pinned `PY_PACKAGES` environment through uv, warmed; 12 synthetic 60-slide decks; M-series Mac; median of 5): one process per file 495 ms, one batch 51 ms, identical output.

[Previous step](20-renderer-and-offline-asset-builds.md) · [Next step](22-pipeline-cache-and-cancellation.md)
