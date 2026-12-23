---
name: merge-threads
description: Merge the work of other T3 threads (their branches and worktrees) into main safely — look threads up by id, show what each holds and what's uncommitted, merge in a temporary worktree (never in the shared checkout), stop at conflicts for resolution, run quick checks on the merged tree, fast-forward main, and clean up merged branches and worktrees. Use for "merge all thread changes into main", "merge and deploy the changes from <thread ids>", "push and merge every thread", "list branches with unmerged content and remove the merged ones", and PR-conflict catch-ups with main.
---

# Merge threads into main

**Landing the thread you are in?** Use the `land` skill instead. This one is for other threads' branches.

The main checkout is shared: other sessions edit files in it while you work. So every merge happens in a temporary worktree, and `main` only ever moves by fast-forward.

```bash
M=.claude/skills/merge-threads/scripts/merge-threads.mjs
node $M plan  7c1c8ac7 9ca8a8ba t3/some-branch      # thread ids (8+ chars) or branch names
node $M merge 7c1c8ac7 9ca8a8ba                    # merges in a temp worktree
node $M continue <worktree> --verify               # after you resolve a conflict and commit; --verify runs the quick checks there
node $M finish <worktree>                          # fast-forward main, remove the temp worktree
node $M branches [--cleanup] [--yes]               # every branch: unmerged / merged / dirty; delete merged ones
node .claude/skills/merge-threads/scripts/tidy.mjs # build folders of settled threads' worktrees, and the disk space they hold
```

`plan`, `merge` and `branches` fetch `origin/main` first. `main` is always checked out in the shared checkout, and that's fine: `merge` starts from `origin/main`, and `finish` fast-forwards `main` there without touching anyone's edits.

## Steps

1. **`plan`.** For each input it shows the branch, the worktree, the commits ahead of main, the patches not yet in main (it detects squash merges and cherry-picks) and any uncommitted files.
   - **Uncommitted work in another thread's worktree blocks the merge.** Don't commit it yourself unless the user says to: it may be half-done. Ask, or message that thread.
   - A thread with no branch worked in the project root, so its commits are already on that checkout's branch.
2. **`merge`.** Branches merge in the order given, with `--no-ff` commits named `Merge <branch>: <thread title>` (the repo's convention).
3. **Conflicts.** The script stops and lists the files. Resolve them in the temp worktree **keeping the intent of both sides**: read both commits' messages and the thread titles. If one side is a squash of the other, keep the newer API. Then `git -C <wt> add …`, `git -C <wt> commit --no-edit`, and `continue`.
4. **Checks.** After a clean merge, `npm run typecheck` is enough: the threads tested their own work, so don't repeat it. Use `--verify` (the verify skill's plain run on the merged tree) only if you resolved conflicts in code. Fix failures in the temp worktree and commit them as a separate commit there.
5. **`finish`.** This fast-forwards `main` only, in the shared checkout if that has it open. If someone's uncommitted edit there is in the way, it says which file and keeps the temp worktree. If `main` moved meanwhile, merge it into the temp worktree first.
6. **Ship** only when the user asked to deploy (the ship skill pushes `main`). Merging is not permission to push.
7. **`branches --cleanup`.** Show the user the `merged` list. Only with their OK, rerun with `--yes`. That deletes only branches whose every patch is already in `main`, whose worktree is clean, and which aren't checked out here. Unmerged branches are never deleted by this script. List them and their commit counts for the user to decide.
8. **Disk space.** `tidy.mjs` lists the build folders left by settled threads. Deleting them needs the user's OK, then `--yes`. Code and commits stay.

## Notes

- A GitHub PR with conflicts ("PR #N conflicts with main"): check out its branch in a worktree, `git merge origin/main` there, resolve, test the files you resolved, push the PR branch. Don't fast-forward `main` for that.
- Threads named in the user's message by id: look them up with this script (T3's local state, read-only) rather than guessing branch names.
