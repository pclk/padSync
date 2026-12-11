---
name: triage-report
description: Diagnose a report the user pastes from padSync — "padSync sync stats" (the sync debug overlay), "# padSync chat latency report" (chat menu → Copy latency report), a bridge job trace JSON, or a Pencil recording — find which stages dominate, map each to the code that owns it, and compare with the previous report of the same kind. Use whenever the user pastes one of these, or says sync/following/chat/dialogue feels slow, laggy or freezes.
---

# Triage a pasted report

```bash
pbpaste | node .claude/skills/triage-report/scripts/triage.mjs              # or: --file <path>
node .claude/skills/triage-report/scripts/triage.mjs --file r.txt --label "after socket fix"
node .claude/skills/triage-report/scripts/triage.mjs --history latency      # past reports of a kind
```

If the report is in the user's message, write it to a scratch file first and pass `--file`. Don't hand-parse it.

## What you get

- `kind`: `sync`, `latency`, `job` or `pencil` (a Pencil recording goes to the ink-bug skill: `ink-repro.mjs new <slug> --from <file>`).
- `headline`: the device and sync config, or the chat, its models and the summary medians.
- `hotspots`: the stages that dominate, each with its **owner** (file and function) and its **lever** (the setting or code that changes it), from `.claude/skills/triage-report/stages.json`. Job traces are parsed with the app's own `src/lib/chat-trace.ts timeline()`, so the stages match the in-app report.
- `notes`: realtime not live (polling fallback), long main-thread stalls (freezes caused by the main thread, not the network), clock skew in raw traces, and so on.
- `comparedWith`: the change against the last report from the same device (sync) or the same models (latency), as before → after with a percentage.

Each parsed report is saved under `~/.padsync/reports/<kind>/`. Pass `--label` with what changed (for example "after the socket fix"), so later comparisons say what they're measuring.

## How to answer

1. Lead with the one or two stages that dominate, in milliseconds and as a share of the wait, and say what each means in plain words.
2. Open the owner file and confirm the cause in code before proposing a change. A stage's owner isn't proof.
3. Propose the change through its lever. Note any trade-off against cost: sync settings change Cloudflare usage (see the cf-usage skill, and `src/lib/usage-forecast.ts`).
4. After the fix ships, ask the user for a fresh report from the same place, rerun this, and report the before → after.
5. If a stage label shows `(not in stages.json: add it)`, add it to `stages.json` with its owner. `tests/agent-skills.test.ts` checks that the labels in that file still exist in the source.
