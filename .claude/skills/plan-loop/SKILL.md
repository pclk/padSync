---
name: plan-loop
description: Work through a padSync plan document (docs/*-plan.md) step by step until it is complete — claim it so no parallel session works the same plan, implement the next open step, run its verification gate, record evidence, mark device/person checks as pending, commit, repeat, and finish with a handoff. Use when the user says "iterate until complete", "read <plan>.md and finish it", "don't stop until it's finished", "this plan is not complete", or names a -plan.md / -progress.md file.
---

# Work a plan to completion

A plan is ordered steps, each with what to deliver, its acceptance checks and a verification gate, ending in a checklist:

```markdown
### 1.1 Store the setting

**Deliver.** What changes, and where. **Acceptance.** What must be true. **Verification gate.** `npm run typecheck`

### Phase 1 checklist

- [ ] 1.1 Store the setting.
```

The script also reads a `<name>-progress.md` table (`| 1.1 | done | notes |`) beside the plan, and `**1. Title.**` phase paragraphs that say how they were *Checked*. A step is ticked only after its outcome, changed files, exact commands and their results are recorded beneath it. Checks that need a physical device, real credentials or a live model are recorded as **pending** and left for the owner.

```bash
P=.claude/skills/plan-loop/scripts/plan.mjs
node $P status  docs/<name>-plan.md          # done / pending / open / untracked, nextStep, the owner's list
node $P claim   docs/<name>-plan.md          # lock it for this session (refuses if another live session holds it)
node $P gate    docs/<name>-plan.md 3.2      # run the step's gate commands, append evidence
node $P gate    docs/<name>-plan.md 3.2 --cmd "npm test" --cmd "npm run check:golden" --tick
node $P handoff docs/<name>-plan.md          # the end-of-session summary (markdown in the JSON)
node $P release docs/<name>-plan.md
```

## The loop

1. `status`. If `complete` is true and `untracked` is empty, there's nothing to do except the owner's list: go to step 7.
2. `claim`. If it refuses, **stop and tell the user**: another session is working this plan. Duplicate parallel runs of the same plan have failed before. Only pass `--steal` if the user confirms the other session is gone.
3. Take `nextStep`. Read that step in the plan, the files it names and the developer-guide chapter for that area. Implement the whole step, not part of it.
4. Run `/verify --run` for the step's change (its own quick checks), then `gate` for the step's own commands. If the step names none, pass the right ones with `--cmd`. A failing gate means fix and rerun. Never tick a failing step, and never move on past one. When a step alters what a device check tests, run that one by name (`--only`). If an older plan's gate asks for full verification, `npm test` or every device check, use the step's own test instead and note it: the owner doesn't want full runs (AGENTS.md, "Testing: only what you changed").
5. On a pass: `--tick` (for checklist plans) or update the step's row in the `-progress.md` table. Add a short note on what changed and why, then **commit the step** (code, plan and evidence together) with a message naming the step.
6. Anything that needs the iPad, the iPhone, the Pencil, a camera, real credentials or a live model and that you can't do: write it under the step as `Pending: …` and leave the box unticked (or the row as `partly`). Then continue with the next step. Don't wait on it and don't retry it. If the devices are connected and unlocked, use the `ship` skill's `install.mjs` and do the check.
7. When nothing is open, there's no final full run: each step was tested as it landed. `handoff` and `release`. Move the pending checks to `docs/owner-checks.md` and what is worth keeping to the developer guide, then delete the plan: git keeps it. Give the user the handoff markdown: what's done, the branch and unpushed commits, and the **Needs you** list. Then stop.

## Rules

- `untracked` steps (in a plan that has a progress table, but the table never mentions them) are not open work. Check them against the code once and add a row.
- Don't rewrite the plan's intent. If a step turns out to be wrong, record the change and the reason under it ("Changed from the plan: …"), as the existing plans do.
- Compaction or a context reset is not a reason to stop: `status` tells you where you are. Re-`claim` (your own lock just renews).
- The user's non-negotiables for native work: the iPad's full-screen drawing experience and its toolbar/gestures must not regress, and native must match native smoothness (`docs/native-app-plan-baselines.md`).
