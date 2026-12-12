# UI design questionnaire

**Answered** (2026-12-12). The owner's answers are in the CSV's `answer` and `answer_text` columns,
and `ui-redesign-plan.md` turns them into steps.

`ui-design-questionnaire.csv` holds 796 UI design decisions for the owner to answer before the
redesign: 100 High, 197 Medium and 499 Low. Three models wrote the questions, each covering a
separate area: GPT 6.2 Astra (the Mac shell, library, notebook and chat), GPT 6.1 Sol (Mac Cards,
Sources, Settings and status) and Gemini 4 Neon (the iPad, iPhone and web, plus a polish pass over
the Mac). Each worked from real screenshots, which are in `ui-design-questionnaire-shots/`. The
`mac-native-*` images are the native Mac app. `mac--*` is the web app in a browser tab at the Mac
window size, and `ipad-sim` / `iphone-sim` are the native apps in simulators.

## How to answer

Open **`ui-design-questionnaire.html`** in a browser. It groups the questions into **50 philosophies**,
single stances that settle 682 of the questions at once, followed by the **114 single questions** that
don't fit a philosophy: 164 decisions in all. Expand a philosophy to see the questions it settles and
override any of them. Answers save in the browser as you go. *Copy answers* puts them on the clipboard
as Markdown, to paste back to Claude; *Export CSV* and *Save JSON* keep a file. Keys: J and K move,
1–6 choose an option, R takes the recommendation, N adds a note.

In the CSV, the `philosophy` column names the philosophy that settles each question. `answer` holds
the owner's choice: `P-13=B` for a question settled by a philosophy, or an option letter.

### Working from the CSV alone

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
