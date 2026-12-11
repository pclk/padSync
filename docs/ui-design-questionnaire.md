# UI design questionnaire

`ui-design-questionnaire.csv` holds 796 UI design decisions for the owner to answer before the
redesign: 100 High, 197 Medium and 499 Low. Three models wrote the questions, each covering a
separate area: GPT 6.2 Astra (the Mac shell, library, notebook and chat), GPT 6.1 Sol (Mac Cards,
Sources, Settings and status) and Gemini 4 Neon (the iPad, iPhone and web, plus a polish pass over
the Mac). Each worked from real screenshots, which are in `ui-design-questionnaire-shots/`. The
`mac-native-*` images are the native Mac app. `mac--*` is the web app in a browser tab at the Mac
window size, and `ipad-sim` / `iphone-sim` are the native apps in simulators.

## How to answer

1. **Answer the High questions first, in order.** Within each tier the questions are sorted with
   structure first: shared across devices, then the Mac's global layout and sidebar, then each
   screen, then the iPad, iPhone and web.
2. **Then filter out the rest.** `depends_on` names the answer a question assumes (for example
   `H-026=A`). If you answered differently, skip that question.
3. Answer with an option letter (from `options`), or write your own. `panel_recommendation` is the
   reviewer's pick and `rationale` says why. Use them, or don't.

## Columns

| Column | Meaning |
| --- | --- |
| `impact` | How much the answer changes how much a user enjoys using the app: High = much more (fixes something confusing, overwhelming or disruptive, or sets the structure), Low = a little (a size, a label, an icon) |
| `device` | `mac-native`, `shared`, `ipad`, `iphone`, `web` |
| `current_behavior` | What the app does today |
| `challenges_principle` | Set when the question challenges a stated principle in `developer/00-philosophy.md` |
| `screenshot` | The image the question is about, relative to this folder |
| `source_reviewers` | Which reviewer(s) asked it (more than one means it was merged from duplicates) |

The iPad's full-screen paper, its circles and gestures, and native smoothness were kept off-limits,
so no question proposes changing them.
