---
name: ship
description: Commit, deploy and install padSync everywhere it runs — push main so deploy.yml ships the Worker and web app to p.siew.dev, restart the Mac bridge, build and install the native app on the iPad and iPhone, rebuild the Mac app. Use whenever the user says deploy, ship, push it live, restart the bridge, rebuild/install on my iPad or iPhone, "they're unlocked", or "padSync is no longer available on my iPad" (free-team signature expired).
---

# Ship padSync

The scripts do the mechanics and print one JSON line at the end. Read it; don't re-derive the steps.

**Finishing a thread's own work?** Use the `land` skill: it commits, merges, pushes and then runs this for you. Use `ship` for what is already on `main`: a restart, a reinstall, or a target that failed.

```bash
node .claude/skills/ship/scripts/ship.mjs --targets worker,bridge,ipad,iphone,mac   # any subset
node .claude/skills/ship/scripts/ship.mjs --targets auto --dry-run                  # what needs shipping and why
node .claude/skills/ship/scripts/ship.mjs --targets mac --since <commit>            # after a push: ship what came after <commit>
node .claude/skills/ship/scripts/install.mjs --device ipad                         # one device only
node .claude/skills/ship/scripts/install.mjs --list                                # what devicectl sees + recorded installs
node .claude/skills/ship/scripts/expiry.mjs                                        # builds about to stop opening
```

## Choosing targets

| User says | Targets |
| --- | --- |
| "deploy", "push it live", "commit and deploy" | `worker` (plus `bridge` if `bridge/` changed) |
| "restart the bridge" | `bridge` |
| "install on my iPad / phone", "rebuild the app" | `ipad` and/or `iphone` |
| "deploy everything", "ship it all" | `auto` first with `--dry-run`, show the plan, then run it |
| "no longer available on my iPad" | `ipad` (the 7-day free signature expired; data is kept) |

- `iphone` means the one that can be reached, then the default. Two are paired (iPhone 16 Pro, iPhone 18 Pro Max). If the user names one, use `device:<model or name>`. If both can be reached and "my phone" is ambiguous, ask once, then save the answer: `install.mjs --set-default iphone "iPhone 18 Pro Max"`.
- `--config Release` for anything about speed or profiling; Debug otherwise.

## Rules

1. **The Worker deploys what is on `origin/main`.** From another branch that hasn't landed, the `worker` target stops and names the `land` command. Once the commit is on `main`, it ships from any checkout.
2. **Commit only with permission.** "commit and deploy" or "push" is permission. `--commit "msg"` stages tracked changes only (`git add -u`); add new files with `--add path1,path2`. Other sessions share this checkout, so never stage untracked files you didn't create. End the message with the session's attribution line.
3. **Order for new data kinds:** the Worker must accept a new entity kind before any client sends it. Ship them in the same run. Apps build while the Worker deploys, but nothing is installed or restarted until the deploy has finished.
4. **The bridge runs from the main checkout**, so restarting it only helps once your commit is there (`land` puts it there; the script checks). **Restarts kill running AI jobs.** The script refuses if an agent CLI is running under the bridge. Tell the user, and only pass `--force-bridge` if they say so.
5. Don't poll the deploy yourself. The script waits for `deploy.yml` (up to 40 min) and then for `https://p.siew.dev/version.json` to show the pushed commit or a later one. `--no-wait` returns the run URL instead.

## Reading the result

- `targets.<name>.ok`: `true`, `false` or `"skipped"` (nothing to do, e.g. an iOS-only push doesn't deploy).
- `needsUser`: things only the user can do. Relay them **verbatim and first**. Examples: unlock the iPad, trust the developer profile, free storage, press a sync preset after defaults changed.
- Install failure types (`failure.type`) and what to do:
  - `SIGNING`: the script copies the signing team into a new worktree by itself, so this is a real sign-in or team problem. Relay the fix.
  - `LOCKED`: retried automatically for 2 min. If it's still locked, ask the user to unlock it, then rerun with `--no-build`.
  - `UNTRUSTED_DEVELOPER`: the user trusts the profile on the device, then rerun with `--no-build`.
  - `NO_SPACE`: ask the user to free space. Don't delete anything on the device yourself.
  - `PROFILE_EXPIRED`: rerun with the build step (it renews).
  - `APP_LIMIT_DEVICE` / `APP_ID_LIMIT`: free-team limits. Explain them; don't work around them.
  - A launch that is `skipped` means the new version is installed but wasn't opened. That's a success.
  - `DEVICE_UNAVAILABLE`: ask for USB, or for the device to be unlocked on the same Wi-Fi.
  - `BUILD_FAILED`: fix the listed `errors`, then rerun.
- A failed deploy includes the failed steps and the tail of their log. Fix the cause, and say which check failed.

Full logs are at the `log` path in the JSON. Read them only when the summary isn't enough.

## After shipping

Tell the user in one short list what went where (for example: "Worker: p.siew.dev serves 1a2b3c4d · bridge: live · iPad Pro: installed, signature expires Dec 18"), then anything in `needsUser`.
