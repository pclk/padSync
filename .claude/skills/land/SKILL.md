---
name: land
description: Finish the thread you are in — commit its work, merge the latest origin/main into it, check what both sides changed, push to main, update the shared checkout, then deploy and install what changed, all in one command. Use at the end of any turn that changed padSync, and for "merge and push", "commit and deploy", "land this", "push it to main". To merge other threads' branches use merge-threads; to install or redeploy what is already on main use ship.
---

# Land this thread's work

Test the change once first (the verify skill). Then run one command in the checkout you worked in:

```bash
node .claude/skills/land/scripts/land.mjs --commit "<message>" --add new/file.ts,other/new.ts
```

`--commit` takes every tracked change; `--add` names the new files. Leave both out if you have already committed. End the message with your attribution line if you use one.

It commits, fetches, merges `origin/main` into your branch, checks the result, pushes to `main` (never with force), fast-forwards the shared checkout, and ships what the landed files need. If another thread pushes in between, it merges again by itself. Don't do these steps by hand, make another worktree or clone for them, or read the script first.

It can take 10 minutes or more when it builds apps. Run it once and wait for it (AGENTS.md, "Waiting").

| Option | For |
| --- | --- |
| `--ship none`, `--ship mac,ipad` | push only, or choose the targets (default `auto`) |
| `--dry-run` | the files, conflicts and targets; changes nothing |
| `--leave-untracked` | new files in the worktree that aren't part of this work |

## When it stops

The last line is JSON. `next` holds the command to run.

- **Uncommitted files:** it lists them. Add `--commit` and `--add`, or `--leave-untracked`.
- **Conflicts:** they're left in your worktree. Keep both sides' intent, `git add` the files, rerun the tests for those files only, and run `land.mjs` again. It commits the merge.
- **The merged code fails a check:** both sides were fine alone. Fix it, then `land.mjs --commit "<message>"`.
- **Shipping failed after the push:** the work is on `main`. Run the `ship.mjs` command from `next`; don't land again.
- `needsUser` is for the user: pass it on first, in its own words.

After a clean merge it runs `npm run typecheck` if both sides changed TypeScript, and an app's build if both changed that app's Swift. Nothing else needs testing again.

## Don't use it

- The user asked for a pull request, or to hold off pushing.
- In the shared checkout (`main`), other sessions have edits too. There it commits only the files you name with `--add` and undoes a merge that conflicts.
