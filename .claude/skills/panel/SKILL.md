---
name: panel
description: Run a multi-model review or second opinion on padSync — UI/workflow reviews with real screenshots, code or bug-hunt sweeps, plan reviews — by delegating to the user's named models (GPT 6.2 Astra/Sol on Codex personal, GPT 6.1 Sol on Codex work, Gemini 4 Neon, Claude Opus work/personal) with a brief that carries the device roles, then collating findings by agreement. Use when the user says "ask 6.2 astra for a second perspective", "have neon 4 and 6.1 sol review", "orchestrate N agents", "cross-check with …", or asks for several models to review, benchmark or audit something.
---

# Panel reviews

The user regularly asks for several models to review something. Each review came back weaker when the reviewers looked only at the web app, or described screens they never looked at. The brief fixes the first problem and `collate` enforces screenshots for the second.

```bash
P=.claude/skills/panel/scripts/panel.mjs
node $P resolve "6.2 astra high, neon 4 medium, 3 6.1 sol high"     # names → delegate_task targets (counts expanded)
node $P brief --topic "library page" --scope ipad,mac --screens library \
  --models "6.2 astra high, neon 4 medium" [--kind ui|code|plan] [--files src/components/Library.tsx]
node $P collate <dir> [--kind ui]                                    # after the reviewers finish
```

## Steps

1. **Resolve** the user's names exactly as they said them (`resolve`). If anything comes back `unknown` or unavailable, say so. **Never substitute a different model.** Call `orchestrator_capabilities` once per thread before the first `delegate_task`. If the roster disagrees with it, fix `.claude/skills/panel/roster.json`.
2. **Brief**: `brief` writes one `<reviewer>.brief.md` per reviewer into a directory, plus the path where that reviewer writes its findings JSON. The brief includes:
   - the device roles from `docs/developer/00-philosophy.md` (the iPad is the main study device; the Mac manages the app and talks to the AI; the iPhone does cards and capture)
   - the things that must not change (iPad full-screen drawing, the circles and gestures, native smoothness)
   - read-only instructions
   - for UI reviews, the screenshot command (`screenshot-tour`)
3. **Delegate**: one `delegate_task` per brief, using its `target`, with the prompt `Read <brief path> and follow it exactly.` For a code sweep across parts of the codebase, split by area first (sync, ink, Worker, bridge, native, cards, chat) so reviewers don't overlap, and pass `--files` per reviewer. Follow each delegate's `next`, and don't poll.
4. **Collate**: `collate <dir>` merges the findings, groups duplicates by screen and wording, ranks them by severity plus the number of reviewers who agree, and **drops UI findings without an existing screenshot** (listed under `dropped`). It writes `collated.md`.
5. **Your own pass**: read the top findings against the code and the screenshots. Reject what's wrong, especially anything that breaks the must-not-change list or puts a feature on the wrong device. Then give the user one ranked plan: what you'd do, what you'd skip and why. If the user asked for fixes, implement them yourself (small ones) or with the plan-loop skill (a long list).

## Notes

- "Review X's work" (for example "review Astra's work") is a review of a diff. Use `--kind code` with `--files` set to the changed files, and have reviewers check both UI and behaviour.
- Benchmarking sweeps ("6 agents benchmark different parts"): `--kind code`, one area per reviewer. Ask for measured numbers with the command used, not impressions.
