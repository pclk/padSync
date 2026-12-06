# 33 · Staging services and real bridge checks

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

Step 33 graduates verification from local `workerd`/mocked-CLI tests to **real external services and a real Mac bridge** (Cloudflare staging Worker + R2 bucket, GitHub OAuth sign-in, Canvas & Panopto course feeds, authorized Claude/Codex CLI execution, and Lectern lecture streaming), while preserving deterministic offline fixtures for expired-session and failure paths so regressions remain reproducible without live credentials.

These two features are grouped together because they both exercise the live network, authentication, and Mac-bridge boundaries that cannot be proven by unit tests alone:
- **FT-010** validates the staging Worker + R2 deployment, real GitHub OAuth sign-in/sign-out, cross-client PDF upload/retrieval, and Canvas/Panopto course discovery (plus deterministic fixtures for expired/unavailable sessions), explicitly recording which checks contacted live services vs fixtures.
- **FT-011** validates the real Mac bridge (`bridge/padsync-bridge.ts`) running an authorized model CLI against a traceable Ask AI job with an attachment across bridge disconnect, real Mac sleep/wake, cancellation, terminal-result retry, and Lectern lecture clip playback.

**Builds directly upon:**
- [09 · Native sync lifecycle](09-native-sync-lifecycle.md) (`PS-041`) — closing native sync socket cleanly on sign-out.
- [15 · Offline notebook and PDF storage](15-offline-notebook-and-pdf-storage.md) (`PS-066`) — mutually exclusive R2 PDF completion vs abort.
- [21 · Course scans and extraction](21-course-scans-and-extraction.md) (`PS-031`) — partial scan safety so failed/partial Canvas/Panopto/folder scans never delete indexed sources.
- [22 · Pipeline cache and cancellation](22-pipeline-cache-and-cancellation.md) (`PS-035`, `PS-036`) — process-group termination on cancellation and preserving stop reason over late completion events.
- [23 · Job claims and terminal delivery](23-job-claims-and-terminal-delivery.md) (`PS-068`, `PS-069`, `PS-070`) — atomic replay-part validation, per-claim lease tokens, and idempotent terminal-update retry.
- [24 · Chat history and polling](24-chat-history-and-polling.md) (`PS-047`) — versioned incremental polling across replacements and reclaims.

**Unlocks downstream steps:** Provides the live staging and bridge confidence needed before shipping offline Ask AI queuing (`FT-032`), course update previews (`FT-022`), and real AI-driven practice/exam generation (`FT-018`–`FT-020`, `FT-040`).

## Existing Foundations & Key Files

- [worker/cloudflare.config.ts](../../worker/cloudflare.config.ts) and [worker/src/index.ts](../../worker/src/index.ts) — Worker deployment config, Durable Object bindings, R2 bucket binding
- [worker/src/auth.ts](../../worker/src/auth.ts) — GitHub OAuth flow, signed `padsync_session` cookies, bridge bearer tokens
- [worker/src/api/files.ts](../../worker/src/api/files.ts) — R2 multipart PDF upload (`create`, part PUT, `complete`, `abort`) and signed download URLs
- [worker/src/api/bridge.ts](../../worker/src/api/bridge.ts) — bridge registration, heartbeat, Lectern tunnel ticket (`lecternTicket`)
- [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) — job claim/lease, status updates, terminal result files, cancellation
- [worker/src/api/chat.ts](../../worker/src/api/chat.ts) — chat turn creation, incremental polling, regeneration
- [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts) — main Mac bridge daemon (`setup`, `status`, `run`, `install`), poll/wake loop, heartbeat, flush, shutdown
- [bridge/lib.ts](../../bridge/lib.ts) — `BridgeApi`, `runAgent()`, `runChatWithFallback()`, `fetchUploads()`, `collectOutFiles()`
- [bridge/canvas.ts](../../bridge/canvas.ts) — `pullCanvas()`, `CanvasConfig`, expired-token 401 handling
- [bridge/panopto.ts](../../bridge/panopto.ts) — `pullPanopto()`, `PanoptoConfig`, `ytdlp()`, `explain()` expired-cookie handling
- [bridge/sources.ts](../../bridge/sources.ts) — `scanCourse()`
- [bridge/lectern.ts](../../bridge/lectern.ts) — `LibraryStore`, `startLectern()`, `/api/speak`, `/api/warm`, media streaming
- [bridge/wake.ts](../../bridge/wake.ts) and [bridge/room.ts](../../bridge/room.ts) — Mac sleep/wake detection and live room WebSocket wake
- [bridge/doctor.ts](../../bridge/doctor.ts) — bridge environment diagnostics
- [src/lib/lectern.ts](../../src/lib/lectern.ts) and [src/components/lecture/LecturePlayer.tsx](../../src/components/lecture/LecturePlayer.tsx) — web Lectern client and clip playback
- [src/components/sources/SourcesView.tsx](../../src/components/sources/SourcesView.tsx) — course source discovery UI and error display
- [tests/worker-api-bridge-e2e.test.ts](../../tests/worker-api-bridge-e2e.test.ts), [tests/worker-api-files.test.ts](../../tests/worker-api-files.test.ts), [tests/lectern-bridge.test.ts](../../tests/lectern-bridge.test.ts) — existing local integration tests
- [docs/developer/08-bridge.md](../../docs/developer/08-bridge.md), [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md), [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md) — bridge and source pipeline design docs

---

## FT-010 · Staging sign-in, storage and course-service checks

**After issue fixes · External services** — Environment & input: One-time account setup and any interactive consent. Subsequent runs use scoped test access. | Related issues: PS-031, PS-041, PS-066

### User & System Goal
Verify the real production-equivalent service stack — a **staging Cloudflare Worker + staging R2 bucket**, an **authorized GitHub test login**, and **designated Canvas + Panopto test course material** — while pairing every live service check with deterministic offline fixtures for expired/unavailable sessions, and producing an explicit audit report recording which checks actually contacted a live external service versus a fixture.

### Codebase Integration Points
- **Staging configuration**: Add an opt-in staging environment configuration (e.g., staging Worker URL + staging R2 bucket binding, documented in a runbook without committing any secrets; credentials read from environment variables or a gitignored local file).
- **Canvas & Panopto deterministic fixtures**: Reuse [bridge/canvas.ts](../../bridge/canvas.ts) (`pullCanvas` accepts injectable `opts.fetch`) and [bridge/panopto.ts](../../bridge/panopto.ts) (`pullPanopto` accepts injectable `YtDlp` runner) to keep deterministic offline fixtures for:
  - Canvas `401 Unauthorized` (expired token) -> verify visible recoverable error message (`"Canvas refused the token (expired?)"`) and zero previously indexed files deleted (`PS-031`).
  - Panopto expired cookies / HTTP 500 folder refusal -> verify `explain()` produces actionable sign-in guidance and zero existing recordings marked deleted (`PS-031`).
  - Provider unreachable / 503 -> verify graceful degraded state.
- **Staging verification runner**: Add `scripts/staging-check.mjs` that runs two clearly separated modes (or combined run with per-check provenance):
  1. `mode: "live"` (when `PADSYNC_STAGING_URL` and scoped test credentials are configured):
     - Verifies GitHub OAuth sign-in & sign-out flow (one-time interactive consent if needed, saving scoped test session; verifies signed-out client receives `401` and closes sync socket per `PS-041`).
     - Uploads a test PDF from Client A through `/api/pdfs` into the staging R2 bucket (`create` -> part PUT -> `complete`), downloads and verifies SHA-256 + renderable bytes on Client B (`PS-066`), then cleans up the test notebook/PDF.
     - Runs Canvas and Panopto discovery against designated read-only test course IDs/folders and asserts expected known files/recordings are discovered.
  2. `mode: "fixture"` (always runs, even offline):
     - Exercises expired Canvas token, expired Panopto cookies, and unreachable provider against deterministic stubs and asserts visible, recoverable errors with zero destructive source reconciliation.

### Architecture, Data Model & Edge Cases
- **Explicit service-contact ledger**: Every check in the runner output MUST emit `{ id, name, target: "live-service" | "fixture", endpointOrStub, status: "pass" | "fail" | "skipped", detail }` so a reviewer can immediately see which checks genuinely contacted GitHub, Cloudflare Staging Worker, R2, Canvas, or Panopto versus mocked fixtures.
- **Secret hygiene**: Never log raw GitHub OAuth cookies, Canvas bearer tokens, Panopto cookies, or bridge tokens to stdout or artifacts (use `maskToken` from [bridge/lib.ts](../../bridge/lib.ts)).
- **Cleanup & idempotency**: Staging PDF upload checks must clean up their created test notebook and R2 object in `finally` so repeated runs do not bloat the staging R2 bucket.

### Step-by-Step Implementation Plan
1. Document staging Worker + R2 setup and scoped test-account prerequisites (without committing secrets).
2. Add deterministic Vitest coverage (`tests/ft010-provider-fixtures.test.ts`) for expired Canvas token, expired Panopto cookies, and partial/unavailable provider responses ensuring visible recoverable errors and zero `deleted` source regressions (`PS-031`).
3. Build `scripts/staging-check.mjs` executing both the live staging checks (when configured) and deterministic fixture checks, writing a structured provenance report (`live-service` vs `fixture`) to stdout and an optional JSON report path.
4. Execute one full staging run with the authorized test login, staging Worker/R2, and designated Canvas/Panopto course material; record the provenance report in Handoff.

### Acceptance & Verification Plan
- **Automated (offline fixtures)**: `npx vitest run tests/ft010-provider-fixtures.test.ts` and `node scripts/staging-check.mjs --fixtures-only` pass.
- **Staging run (live services)**: `PADSYNC_STAGING_URL=... node scripts/staging-check.mjs` confirms:
  - Sign-in and sign-out succeed and signed-out requests are rejected (`401`).
  - PDF uploaded on Client A is retrieved with matching SHA-256 on Client B via staging R2.
  - Known Canvas/Panopto course items are discovered.
  - Expired access fixtures yield visible, recoverable errors.
  - Report explicitly lists which checks contacted live services.

---

## FT-011 · Real bridge and provider job recovery

**After issue fixes · Mac bridge** — Environment & input: A test Mac and authorized model CLI session. A person schedules an actual sleep and wake window. | Related issues: PS-035, PS-036, PS-047, PS-068, PS-069, PS-070

### User & System Goal
Prove that the real Mac bridge (`bridge/padsync-bridge.ts`) running an authorized local model CLI (`claude` or `codex`) and Lectern server handles real operational disruptions cleanly — **disconnected bridge**, **real Mac sleep and wake**, **mid-run cancellation**, **retry of an already-completed terminal result**, and **lecture clip playback from a known timestamp** — with identical answers and returned files visible on both Mac and iPad.

### Codebase Integration Points
- **Bridge daemon & API**: [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts), [bridge/lib.ts](../../bridge/lib.ts) (`BridgeApi`, `runAgent`, `collectOutFiles`), [bridge/wake.ts](../../bridge/wake.ts) (`watchWake`, `STEADY_MS`), [bridge/room.ts](../../bridge/room.ts) (`watchRoom`), [bridge/doctor.ts](../../bridge/doctor.ts).
- **Worker job & chat lifecycle**: [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) (claim lease `PS-069`, idempotent terminal update `PS-070`), [worker/src/api/chat.ts](../../worker/src/api/chat.ts) (versioned incremental polling `PS-047`, atomic replay `PS-068`).
- **Lectern lecture playback**: [bridge/lectern.ts](../../bridge/lectern.ts) (`LibraryStore`, `startLectern`), [src/lib/lectern.ts](../../src/lib/lectern.ts), [src/components/lecture/LecturePlayer.tsx](../../src/components/lecture/LecturePlayer.tsx).
- **Traceable job harness**: Add `scripts/bridge-recovery-check.mjs` that submits traceable questions (with a small known attachment, e.g., a 1-page image/text file) against a local or staging Worker with a real bridge attached, polls both Mac and iPad views, and asserts terminal state, answer text equality, returned file integrity, and Lectern playback start position.

### Architecture, Data Model & Edge Cases
- **Five required operational scenarios**:
  1. **Disconnected bridge -> reconnect**: Stop the bridge -> submit a traceable question with a small attachment -> verify the job stays queued with a visible bridge-offline status -> start the bridge -> verify it claims, executes with the authorized CLI, completes (`status: "done"`), and both Mac and iPad display the exact same answer and attachment/returned files.
  2. **Real Mac sleep & wake**: Submit a traceable job (or queue one immediately before sleep), trigger a real Mac sleep window (scheduled by operator via `pmset sleepnow` or lid/display sleep for 30–60 s) and wake -> verify `watchWake` ([bridge/wake.ts](../../bridge/wake.ts)) reconnects `watchRoom`, reclaims or completes the job cleanly without stale lease conflicts (`PS-069`) or merged stale text (`PS-047`).
  3. **Cancellation mid-run (`PS-035`, `PS-036`)**: Submit a multi-step prompt -> cancel from UI/API while the agent is streaming -> verify terminal status is `cancelled` (never overwritten by a late completion event) and verify zero orphaned CLI/extractor descendant processes remain (`ps` check).
  4. **Retry of a completed terminal result (`PS-070`)**: Simulate a dropped HTTP response on finalization (or replay the same claim's terminal update payload) -> verify the Worker accepts it idempotently, preserves **exactly one** result and one set of returned files, and does NOT re-run the model CLI.
  5. **Lecture playback from a designated local fixture**: Seed a small deterministic Lectern fixture directory (`<tmp>/TEST101/module.json`, `sources/lec1.json`, `media/lec1.mp4` with known duration/words) served by `bridge/lectern.ts` -> open the lecture clip at a known timestamp (e.g., `t = 12.5s`) in [src/components/lecture/LecturePlayer.tsx](../../src/components/lecture/LecturePlayer.tsx) -> assert `<video>.currentTime` starts at `12.5 ± 0.5s` and playback advances cleanly.

### Step-by-Step Implementation Plan
1. Create a small, self-contained Lectern fixture generator (creating a minimal valid MP4 + `module.json` + `sources/<id>.json` with word timestamps) for reproducible lecture playback verification.
2. Add automated local-Worker + mocked-CLI regression tests (`tests/ft011-bridge-recovery.test.ts`) covering disconnected queue -> claim, cancellation + child-process exit, idempotent terminal-result retry, and Lectern clip seek.
3. Build `scripts/bridge-recovery-check.mjs` to drive the real bridge + authorized CLI on a test Mac (with an interactive pause prompt for the operator's scheduled Mac sleep/wake window) and compare Mac vs iPad rendered turn text and returned files.
4. Run `node bridge/padsync-bridge.ts doctor` and execute `scripts/bridge-recovery-check.mjs` on the test Mac with a signed-in iPad; record terminal states, sleep/wake window timestamps, and clip seek results in Handoff.

### Acceptance & Verification Plan
- **Automated**:
  - `npx vitest run tests/ft011-bridge-recovery.test.ts tests/worker-api-bridge-e2e.test.ts tests/lectern-bridge.test.ts` passes.
- **Real Mac bridge + iPad run**:
  - Disconnected-bridge, sleep/wake, cancellation, and terminal-retry jobs each reach their expected terminal state (`done` or `cancelled`).
  - Mac and iPad show identical answer text and returned files; retry preserves exactly one result without rerunning the CLI.
  - Designated Lectern clip starts at the expected timestamp (`± 0.5 s`).

---

## Step-Wide Verification Gate

Before marking Step 33 complete, run:
1. `npm run typecheck`
2. `npm test`
3. `npx vitest run tests/ft010-provider-fixtures.test.ts tests/ft011-bridge-recovery.test.ts`
4. `node scripts/staging-check.mjs --fixtures-only`
5. Run live staging (`FT-010`) and real Mac bridge + sleep/wake (`FT-011`) checks when staging credentials and test Mac are available, recording exact service-contact provenance and outcomes in Handoff (leave pending if credentials/hardware are unavailable).

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (156 files, 1,484 tests); `npx vitest run tests/ft010-provider-fixtures.test.ts tests/worker-api-bridge-e2e.test.ts tests/lectern-bridge.test.ts` ✓; `node scripts/staging-check.mjs --fixtures-only` ✓ (5 fixture checks). No staging Worker, staging credentials, Canvas/Panopto test courses or real bridge session were available in this session.

- [ ] FT-010 — Runner and fixtures done; **pending: one live run against a staging Worker + R2 with the test login and the designated Canvas/Panopto course** (setup in `docs/developer/12-testing-and-operations.md`). `tests/ft010-provider-fixtures.test.ts` 5 ✓: an expired Canvas token (401), Canvas down (503) and unreachable, expired Panopto cookies, and a Panopto folder listing refused with HTTP 500 each give an actionable error that `downloadSummary` shows, leave the local files alone, and — after the rescan and `reconcile` against the sources indexed before — mark nothing deleted (PS-031). `scripts/staging-check.mjs`: fixture checks always (via the test above), live checks when configured — session accepted, sign-out clears the cookie and a signed-out request gets 401, a PDF through `/api/pdfs` (create, parts, complete) read back by a second request with the same SHA-256 then aborted and swept, Canvas and Panopto finding named items; every check labelled `live-service` or `fixture` with its endpoint or stub, tokens masked, `--report` JSON. The live path was exercised against the local Worker (`PADSYNC_STAGING_URL=http://localhost:8787`, harness session): sign-in ✓, sign-out/401 ✓, PDF SHA-256 ✓, Canvas/Panopto skipped (not configured) — local, not staging, so it doesn't count as the live run.
- [ ] FT-011 — Automated part done; **pending: the real bridge + authorized CLI run with a scheduled Mac sleep/wake window and a signed-in iPad**, via `scripts/bridge-recovery-check.mjs` (interactive: stop/start the bridge, sleep the Mac, cancel mid-run; answers read back by two clients must match; leftover agent processes looked for with `pgrep`), plus a lecture clip opened at a known time on the devices. `tests/worker-api-bridge-e2e.test.ts` (the real bridge CLI against the Worker's routes with a fake agent that logs its runs) gains: a question asked while the bridge is off stays queued, then is answered once it starts, the agent run once; a cancelled job leaves no agent process alive and stays cancelled after a late finish could have arrived (PS-035/PS-036); a finish lost twice is delivered once more without running the agent again (PS-070). A Lectern fixture generator and an automated clip-seek test in a browser were not built: Lectern's ranged media serving is covered by `tests/lectern-bridge.test.ts`, and the player's start at `target.t` (`LecturePlayer.tsx`) needs the device check.

[Previous step](32-apple-integration-and-accessibility-checks.md) · [Next step](34-content-reference-corpus-and-conversion-preview.md)
