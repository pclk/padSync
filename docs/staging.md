# Staging checks (FT-010)

`scripts/staging-check.mjs` checks a deployed padSync against real services and says, for every
check, whether it contacted a live service or a fixture. Fixtures (expired Canvas token, expired
Panopto cookies, a provider down) always run and need no network.

## One-time setup

1. **A staging Worker and R2 bucket**, apart from production: in `worker/`, deploy under another
   name with its own Durable Object namespace and R2 bucket (`wrangler deploy --name padsync-staging`
   with a staging section in the Wrangler config, or `cf` with the same settings), its own
   `SESSION_SECRET`, `SYNC_SECRET` and GitHub OAuth app (callback
   `https://<staging host>/api/auth/github/callback`), and `ALLOWED_GITHUB_LOGIN` set to the test
   GitHub account. Never point it at production's bucket or room.
2. **A session for the test login**: open the staging URL in a browser, sign in with GitHub, and copy
   the `padsync_session` cookie's value. It lasts a year; keep it in a gitignored file or your shell's
   secrets, never in the repo.
3. **Course material (read-only)**: a Canvas access token for a test course you may read, its id and
   one file name it holds; a Panopto folder URL you can see, signed in in a browser (or a cookies
   file), and one recording title in it.

## Run

```bash
node scripts/staging-check.mjs --fixtures-only        # offline
PADSYNC_STAGING_URL=https://padsync-staging.example.workers.dev \
PADSYNC_STAGING_SESSION="$(cat ~/.padsync-staging-session)" \
CANVAS_BASE=https://canvas.example.edu CANVAS_TOKEN=… CANVAS_COURSE=12345 CANVAS_EXPECT="Lecture 1.pdf" \
PANOPTO_FOLDER_URL="https://example.panopto.com/Panopto/Pages/Sessions/List.aspx#folderID=…" \
PANOPTO_BROWSER=chrome PANOPTO_EXPECT="Lecture 1" \
node scripts/staging-check.mjs --report staging-report.json
```

Live checks: the session is accepted (`/api/status`); sign-out clears the cookie and a request
without one gets 401; a PDF uploaded through `/api/pdfs` (create, parts, complete) reads back on a
second request with the same SHA-256 (then aborted and swept, so runs don't pile up in R2); Canvas
and Panopto find the named items. Tokens and cookies are printed masked. Paste the report into the
step's handoff.
