# Cards (mini ACS)

Flashcards inside padSync, reviewed with spaced repetition. They replace Anki Card Studio's review
(plan: `anki-card-studio/docs/STUDY-PIPELINE-PLAN.md` §7.3–7.4). Code: `src/lib/cards.ts`,
`src/components/cards/`.

```
┌──────────────── /cards?notebook=<id> ────────────────┬──────────── chat ────────────┐
│ Review: the card, Show answer, Again·Hard·Good·Easy  │ sees the card on screen and  │
│ Browse: list · editor · preview                      │ every card in view; returns  │
│                                                      │ changes as out/cards.json    │
└──────────────────────────────────────────────────────┴──────────────────────────────┘
```

## Getting there

- **Library → Cards**: every notebook's cards. The badge counts what's waiting today (due + new).
- **Notebook → Cards** (Mac tool sidebar): that notebook's cards. New cards go into it.
- The picker in the header switches between all notebooks and one.

## Cards

| Field | Meaning |
| --- | --- |
| `type` | `basic` (front asks, back answers) or `cloze`. |
| `front` | Markdown + LaTeX, inline SVG allowed (sanitised like HTML pages). On a cloze card, the text with Anki deletions `{{c1::answer}}` or `{{c1::answer::hint}}`. Each number is asked on its own; the others show their answer. |
| `back` | The answer; on a cloze card, optional extra shown with the answer. |
| `source` | `{ quote, cite }`: the passage the card is based on, quoted exactly. Shown with the answer. |
| `concept`, `tags` | Optional; `concept` is the concept id from the course's tree. |
| `suspended` | Kept, never asked. |

A card is an entity of kind `card`: `notebookId` is the notebook it is for, `parentId` its section
(or empty). Deleting is a soft delete, like everything else.

## Review and scheduling

- **FSRS-7** through [`ts-fsrs`](https://github.com/open-spaced-repetition/ts-fsrs) 6.0.0 with its
  default weights and learning steps, no fuzz. Settings (gear): **target recall**
  (default 90%) and **new cards a day** (default 20). Both are per device for now.
- Each thing a card asks (the card, or one cloze number) has its own `cardstate` entity, id
  `<cardId>:<n>` (`n` is 0 for a basic card), parentId the card. Its `data` is when it's due, when
  it was first and last answered, and the rest of the FSRS state as the library keeps it. Content
  and schedule are separate rows, so editing a card on the Mac while reviewing it on the iPad never
  overwrites either.
- The queue: due prompts first, most overdue first, then new prompts in the order they were made,
  up to the day's allowance (a prompt counts against the day it was first answered).
- Keys: **Space**/**Enter** shows the answer; then **1–4** answers (Space = Good); **Z** undoes the
  last answer. The buttons show when each answer would bring the card back.
- Every answer is logged as a `card_review` event (`card`, `n`, `rating`, `tookMs`, FSRS state
  before and after); an undo logs `card_review_undo`. Events go to the server's append-only log, so
  the weights can be fitted to this history later.
- Card reviews don't count as editing the notebook (the library's "edited" time ignores them).

## The chat

The right side is padSync's chat, with the cards as its context instead of the notebook picker:
`README.md` (the format, and how to return changes), `cards.md` (the card on screen first, then the
rest) and `cards.json`. With a notebook chosen and **Notebook text** ticked, `notebook.md` (the
notebook's page text and typed notes, no handwriting) goes too, so "propose cards from this
notebook" works. Card chats are kept apart from the notebook's chats (their notebook id is
`cards:<notebookId>`).

The AI never changes cards directly. It writes `out/cards.json` with only what changes:

```json
{ "cards": [
  { "id": "Vq3…", "back": "A set of non-empty, pairwise disjoint subsets whose union is A." },
  { "id": "k9P…", "delete": true },
  { "front": "The {{c1::equivalence classes}} of ~ partition A.", "source": { "quote": "…", "cite": "Rosen §9.5" } }
] }
```

The reply then shows **Review card changes** (new / changed / removed, each ticked), and nothing is
saved until **Apply**. New cards go into the notebook in view (or, under All notebooks, the card on
screen's notebook).

## Not yet

- Cards proposed automatically at the end of Consolidation & Review. The cards chat has the
  recorded gaps and misconceptions (docs/study.md): ask it to *make cards from my gaps*.
- The native iPad notebook has no Cards button (use the library). Review in the apps is this web
  page (in the app's web view); there is no native review screen.
- Review settings sync per device, not per course; fitting FSRS weights to the review log. The
  iPhone's reminders assume the default 20 new cards a day (the setting lives in the web view).
- Export to Anki (`.apkg`) and import from Anki Card Studio projects (not migrated, by decision).

## On the iPhone

The iOS app is universal (`ios/README.md`). On an iPhone the library and `/cards` are the web
screens, notebooks open in a read-only reader with a **Cards** button for that notebook's cards,
and the app schedules local reminders (`ios/PadSync/Cards/CardReminders.swift`): one a day at 9:00
for the next week when cards will be waiting, and the icon's badge for what's waiting now, both
counted from the card rows in the app's own store. Tapping a reminder opens `/cards`.

Inside the app (bridge version 3, `padsyncNative.version`), `/cards` and the library's count read
and write that same store through `padsyncStore` (`cardsAppStore` in `src/lib/cards.ts`), reviews
go into the app's event log, and the screen re-runs its queries when the store changes. The web
view's own copy is only a fallback (a browser, or an older app build): on a new device it lags
hours behind while the ink history downloads, and cards, written last, arrive last. They're
rescheduled each time the app goes to the background. (A free Apple ID can't receive push
notifications, so a review on another device moves them only once the phone has synced.)

## Deploying

The Worker must accept the new entity kinds (`card`, `cardstate`) and the chat context scope
`cards` before any client sends them: a push with an unknown kind is rejected whole. Merging to
`main` deploys the Worker with the app. The iPad app needs a rebuild to keep card rows in its native
store; an older build drops them there, but its web screens (the library, `/cards`) keep their own
copy, so cards work in it either way.
