# The interface vocabulary

Use these names when adding a label. They record decisions from the
interface questionnaire in `docs/ui-design-questionnaire.md`. P-05 calls
for one vocabulary across devices and P-06 reserves technical names for
diagnostics. The question ids in each row explain the choice. Check the
actual screen when writing instructions for a specific client. For example,
the Mac browser chat still uses **Latency trace** and **Copy latency report**.

## Places

| Use | Not | Where it applies | From |
| --- | --- | --- | --- |
| **Library** | All notebooks, Home | the main collection, on every device | H-020, L-072 |
| **Top level of Library** | Root, Home folder | the place above every course and folder | L-075 |
| **Books** | Bookshelf, Reading | the reading-material destination | H-020, L-092 |
| **Cards** | Flashcards, Deck | the destination. Write **flashcards** in links from other features | L-019 |
| **Review**, **Browse**, **To approve** | Approve tab, Pending | desktop web tabs. The phone calls the queue **Approve** | P-50 |
| **Chats** | Threads, Conversations | the list of every conversation. One conversation is a **chat** | P-49, L-086 |
| **Sources** | Sources and pipeline, Pipeline | a course's files, study pages and setup | P-38 |
| **AI activity** | Live activity | a course's runs, under one name whether or not one is going. A dot marks a live run |  |
| **Jobs** | Job manager | the iPhone tab for starting course work and controlling jobs |  |
| **Course files and jobs** | Pipeline | the link to Sources from elsewhere | L-020 |
| **Archive** | Archived folders, Hidden | where archived folders wait. The actions are **Archive** and **Unarchive** |  |
| **Recently deleted** | Trash, Recently Deleted | in navigation and in prose | L-026 |
| **Settings** → **Account and sync** | Account / Sync split | one section on every device | L-096 |
| **Help and Developer Documentation** | Developer guide | the Mac Help menu item for the bundled guide | L-113, H-098 |

## Things

| Use | Not | Notes | From |
| --- | --- | --- | --- |
| **Page** | Section, Sheet | one piece of notebook paper. "Section" stays in code only | H-014, M-009 |
| **Untitled notebook** | Title, New notebook | the placeholder for a new notebook's name | L-079 |
| **Front** / **Back** | Asked / Answer | the two sides of a card | L-438 |
| **Needs approval** | Pending, Waiting, To review | an AI-made card no one has approved yet | L-089, L-287, L-306 |
| **Draft**, **Needs review**, **Added** | Mixed | the three states of any AI result | H-009 |
| **Voice note**, **Dialogue** | Voice message | a recorded note, and the spoken conversation with the AI | L-084 |
| **Overview**, **Lesson** | Reference, Study guide | a week's two study pages: one before the lecture, one read top to bottom after it |  |
| **Textbook**, **From the book** | Reading, Reference PDF | the course's book in Sources, and its blocks on a study page |  |
| A drop-down names what it opens: **Slide · Chapter 1, p. 5** | See the original, More info | a study page never sends you to another file |  |
| **Routine** | Macro, Workflow, Shortcut | a named list of ⌘K rows run one after another |  |
| **Paper** names: Blank, Dots, Fine dots, College ruled… | Dotted vs Dots | one ordered list shared by every client | L-085 |
| **Again**, **Hard**, **Good**, **Easy** | | one exact colour each, the same on every client | L-090 |
| **Data folder** | Store, Store path | where the local database lives (Advanced only) | L-363 |

## Actions

| Use | Not | From |
| --- | --- | --- |
| **Import** | Add file, Upload | L-021, L-015 (arrow into a tray icon, never the same symbol as Export) |
| **Follow iPad** | Follow the iPad, Follow | L-081 |
| **Sign in with GitHub** | Login, Connect GitHub | L-097 |
| **Scan folder** | Update sources, Rescan folder | L-376 |
| **Update page layout** | Render study pages | L-397 |
| **Build study pages** | Run pipeline | P-06 |
| **Copy diagnostic report** | Copy latency report, Copy trace | L-051, L-273 |
| **Start new chat from here** | Branch | L-242 |
| **Copy conversation as Markdown** | Copy all | L-245 |
| **Create folder** | OK, Create | L-187 |
| **Move here** | Move to <long name> | L-185 |
| **Back to Library** | Close, Done | L-433 |
| **Clear search** | | L-414 |
| A menu command that needs another choice ends in **…** | | L-018 |

## The AI and the Mac

| Use | Not | From |
| --- | --- | --- |
| **AI on this Mac** | the bridge | P-06, P-31 |
| **AI on your Mac** | Mac bridge tokens | P-06, the section of the browser's Settings that holds the Mac's device tokens |
| **AI is ready on this Mac** | Bridge running | L-101 |
| **Set up this Mac to answer AI requests** | Bridge not installed | L-102 |
| **Reconfigure this Mac…** | Set Up Bridge Again… | L-106 |
| **Refresh status** | Refresh | L-103 |
| **View diagnostic log** | Open bridge log | L-104 |
| **Other models consulted** | Sub-agents | L-268, in chat and in Settings. Show each one's role, then its model (L-271) |
| **Background task** | unnamed helper | L-253 |
| **Finished**, **Stopped** | Done, Cancelled, Aborted | L-269, L-038 |
| **Steps**, each with its title and state | Execution sequence, `maths · running` | P-06. The step's id, phase and raw state stay in its details |
| **Reply timing** | Latency trace | L-272 |
| **Review AI results (N)** | Returned files | L-275. Show a friendly title, with the file name in the details (L-276) |
| **Waiting for your Mac…** | Queued, Waiting for the Mac bridge | L-250 |
| **Run details** | Live activity, Execution log | a run's steps and counts beside the page it is writing. The name stays the same while it runs |
| Stage labels describe the task: **Laying out pages**, **Consulting another model** | Rendering artifacts, Spawning sub-agent | L-047 |
| A failure names the action: **Could not update sources** | Error, Pipeline failed | L-039 |

## Writing style

- Use British spelling everywhere: colour, summarise, organise (L-069).
- Use sentence case, with a verb that names the result: "Pages updated", not "COMPLETED" (L-400).
- Dates are short and relative ("2 min ago", "Yesterday", "Dec 3"), with the exact time on hover (P-41).
- Sort names: **Title A–Z** (L-074), **Edited date** and **Created date**, each with a direction (L-152).
