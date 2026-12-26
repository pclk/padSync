---
name: ux-audit
description: Compare real padSync screenshots across Mac, iPad, iPhone and web, review usability for a student task and independently validate concrete visual fixes. Use for the nightly visual audit.
---

Follow the audit protocol in ../quality-report/SKILL.md. From the repo root run

```sh
Q=.claude/skills/quality-report/scripts/quality.mjs
node "$Q" run ux-audit
```

Read screens.json, states/overflow.json, compare.html and the PNGs. The tour's mac is Chromium. Only native-mac contains the real Mac app. The tour covers supported major screens, states adds narrow, tablet and desktop widths with light, dark, empty and populated library views. The comparison is against the last completed audit. Changed bytes are a review cue, never proof of a defect. Report expected, received and distinct images separately. Check the named missing list even on the first night. absentSinceLast is a separate historical comparison. Identical files can represent one view behind two supported entry points. Inspect failure logs and recovered steps. Include previous keys and proof for reviewers to recheck independently. Inspect the PNGs before describing them.

Use the panel skill's roster and device roles for two independent read-only vision reviews (Astra 6.3 and Claude Opus 5.6 Work). Give both the same captured files, no new tours, and no access to each other's conclusions. Ask one to start studying Week 3, follow citations, annotate and resume. Ask the other to manage sources, choose models, check progress, capture material and approve a card. Both should look for hidden or duplicate actions, alignment, clipping, touch targets, vocabulary, contrast and interference with writing. Review every supported device. Each writes reviewer-a.json or reviewer-b.json under the run directory with summary, screens (array of PNG paths exactly as in screens.json) and findings with screenshot evidence. If either review is unavailable, mark the run blocked.

Check the combined findings against actual UI code and docs/developer/00-philosophy.md. Only reproducible unambiguous defects are visual. A preference, intentional change or broad redesign is a decision. Use a current PNG as proof. Finish as in the protocol. For an eligible change, run `node "$Q" after "$id"`, inspect the new compare.html and have an independent reviewer compare before/after at the affected size and another size. Reject any regression or incomplete recapture.
