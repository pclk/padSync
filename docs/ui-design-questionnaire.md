# UI design questionnaire

**Answered** (12 December 2026) and built. `ui-design-questionnaire.csv` holds 796 UI design
decisions, 100 High, 197 Medium and 499 Low, with the owner's choice in `answer` and what it means in
`answer_text`. The [philosophy](developer/00-philosophy.md) and the
[interface vocabulary](developer/ui-vocabulary.md) cite them by id.

Later decisions win. For example, the notebook on the Mac keeps its whole bar in view (24 December
2026, after a day hidden past the top edge), which replaces the three-control toolbar of P-21.

**50 philosophies** (P-01 to P-50) settle 682 of the questions, and the other **114** were answered
one by one. The `philosophy` column names the one that settles a question. `answer` holds `P-13=B`
for those, or an option letter from `options`. Three have no answer (L-410, L-421, L-435) and took
`panel_recommendation`.

Three models wrote the questions from real screenshots: GPT 6.2 Astra (the Mac shell, library,
notebook and chat), GPT 6.1 Sol (Mac Cards, Sources, Settings and status) and Gemini 4 Neon (the
iPad, iPhone and web). The screenshots and the page used to answer are in git history:
`git show 0695d4b6:docs/ui-design-questionnaire-shots/<name>.png`.

## Columns

| Column | Meaning |
| --- | --- |
| `impact` | How much the answer changes how much a user enjoys using the app: High = much more (fixes something confusing, overwhelming or disruptive, or sets the structure), Low = a little (a size, a label, an icon) |
| `device` | `mac-native`, `shared`, `ipad`, `iphone`, `web` |
| `current_behavior` | What the app does today |
| `challenges_principle` | Set when the question challenges a stated principle in `developer/00-philosophy.md` |
| `screenshot` | The image the question was about. The images are in git history; see above |
| `source_reviewers` | Which reviewer(s) asked it (more than one means it was merged from duplicates) |

The iPad's full-screen paper, its circles and gestures, and native smoothness were kept off-limits,
so no question proposes changing them.
