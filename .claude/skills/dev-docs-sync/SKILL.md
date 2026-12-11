---
name: dev-docs-sync
description: Keep padSync's developer guide (docs/developer/*.md, served in the app at /doc, with glossary tooltips from terms.json) in step with the code — find which chapters a change affects, update them, add glossary terms for new technical words, and catch stale code paths and unknown terms that would break the /doc build. Use after a feature or behaviour change lands, when the user asks to update or expand the docs, or when the build fails with "unknown term".
---

# Keep the developer guide true

The guide's purpose (as the user put it) is to explain how the app works inside, in plain language. Technical words get a dotted underline and a tooltip: `[[key]]` or `[[shown text|key]]`, explained by `docs/developer/terms.json`. An unknown key **fails the build** (`src/components/doc/guide.ts`). Chapter 00 (philosophy) sets priorities and device roles. Change it only when the user decides something new about those.

```bash
D=.claude/skills/dev-docs-sync/scripts/docs-check.mjs
node $D map            # changed files (vs origin/main + uncommitted) → the chapters that cover them
node $D check          # unknown/incomplete terms, unused terms, code paths in chapters that no longer exist
```

## After a change

1. `map`, then read each listed chapter's part about those files.
2. Fix whatever the change made untrue: behaviour, names, numbers (timings, limits, counts), commands, file paths. Add a paragraph for a new user-visible behaviour or concept, in the chapter that owns the area (`AREAS` in the script).
3. Write for the user: say what happens and why before how. Keep the guide's style: short sentences, concrete examples, no marketing.
4. A new technical term: add `{ "term", "tip", "label"? }` to `terms.json` (the tip is one or two plain sentences) and mark its first use in each chapter with `[[key]]`.
5. `check` must pass, then `npm run build` (the guide is built into the frontend; `docs/developer/**` changes deploy with the app).
6. History worth keeping (a plan finished, an approach replaced) goes in `13-history.md` in a sentence or two, not in the other chapters.

`check` lists stale paths. It skips mentions whose sentence says the thing was removed or lives on in git history. A stale path usually means the file moved: find its new home (for example `git log --follow`, or `find`) and update the reference.
