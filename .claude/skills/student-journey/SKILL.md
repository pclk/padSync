---
name: student-journey
description: Test a realistic padSync study session with a rotating scripted check plus exploratory UI interactions against a private Worker. Use for nightly workflow testing.
---

Follow the audit protocol in ../quality-report/SKILL.md. Run

```sh
Q=.claude/skills/quality-report/scripts/quality.mjs
node "$Q" run student-journey
```

Read journey.json, scenario.log and any shots. The planner prioritizes changed files within a 13-journey rotation. Alongside publication, writing, math chat, following, offline work, phone review, revisions and quota recovery, it covers notebook switches, interrupted answers across devices, simultaneous offline edits, interrupted processing and studying while reviewing cards. Exercise the goal in journey.json. The switch fixture has a second notebook and the multitask card belongs to Vectors. The quota case uses simulated provider limits. A scripted pass covers only its assertions.

Independently try a student path. Run `node "$Q" explore "$id"` with the initial empty steps.json, then read trace.json and the screenshots. Choose controls from the accessibility snapshots, without looking up test selectors. Add up to 30 actions to steps.json in this directory and run explore again. Each replay starts in a fresh local room with signed-in web devices, a five-page notebook and a phone card. Use a changed path, network interruption, undo or switch of device to probe an edge. Preserve failing evidence before changing steps.

```json
[{"device":"ipad","action":"scroll","dy":900},{"device":"mac","action":"inspect"}]
```

Use mac, ipad or phone. Other actions are click (role, exact name), fill (name, text), expect (text), key (key), drag (from and to as [x,y]), offline (enabled boolean), reload. Include steps on two clients after setup. Use inspect or expect on the receiving client. Include a journey object in review.json with the assigned key, observed outcome (observed) and proof filename from this run. Mark blocked if the assigned goal could not be exercised. An observed defect with saved evidence is a valid result. For flows needing course, job or bridge fixtures, use the named scenario's existing seed setup in a temporary private Worker probe to exercise extra steps. Keep model calls simulated and use test credentials. Distinguish actual interaction, simulated input and anything unexercised. Never infer native performance from touch emulation.

Confirm a failure with the same steps and independent review. Preserve logs and screenshots. Finish per the protocol. Only a reproducible bug or missing regression test can qualify. For a repair replay the failing path, run only its named check and verify the previously failing assertion passes. Add the smallest practical regression test.
