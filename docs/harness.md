# The agent harness

How the model you're talking to (the **lead**) calls on other models as **sub-agents**, reads
what they return and makes the call. Any lead works the same way, and there's no fixed reviewer:
whatever model the chat is on can consult the others. The Mac runs everything; the Worker only
records the sub-agents' cards and relays a stop. Code: `bridge/harness.ts` (sessions, pool, tools),
`bridge/harness-tools.ts` (tool definitions and the prompt guide), `bridge/harness-mcp.ts` (the
MCP server each lead's CLI starts), `bridge/subagent-policy.ts` (the setting, shared with the app
as `src/lib/subagents.ts`); in padSync `src/components/chat/Subagents.tsx` (the cards) and
`src/components/SubagentSettings.tsx` (Settings → Models → Sub-agents).

```
 chat turn ──▶ bridge: handleJob ──▶ lead CLI (claude / codex / agy)   ──stdio──▶ harness-mcp.ts
                  │ opens a session                                               │ HTTP, per-run token
                  ▼                                                                ▼
             HarnessHub ◀──────────────── list_agents · spawn_agent · wait · … ───┘
                  │ setting enforced here; pool: per login and per Mac
                  ▼
             sub-agent CLIs (read-only, own temp folder, no tools of their own)
                  │ cards, as they change                     ▲ ids the student stopped
                  ▼                                           │
   Worker: job_subtasks ──(chat hint)──▶ Mac and iPad chat show cards · Stop ──┘
```

## 1. The lead's tools

| Tool | What it does |
| --- | --- |
| `list_agents` | The models the setting allows, their efforts, and each login's plan usage |
| `usage_limits` | Claude and Codex 5-hour and weekly use with reset times (`bridge/usage.ts`); Gemini reports none |
| `spawn_agent` | Starts a sub-agent: `agent` (`account/model`), `effort`, `title`, `task`, `context`, `files`, `background`. Returns an id at once |
| `wait` | Waits up to 240 s for some or all, returning each answer; call again for the rest |
| `check_task` / `cancel_task` | Progress without waiting; stop one |
| `verify_quotes` | Code checks that quotes are word for word in a file of the lead's folder |

The lead's prompt gets a short guide (`harnessGuide`): when to consult (proofs, calculations,
exam-critical or ambiguous questions, large work, or when asked), to brief fully since a sub-agent
doesn't see the chat, to prefer a different model family, to check quotes, and to say in its reply
what it asked whom and why it decided as it did. In dialogue mode it only consults when asked.

**Attached per run**, nothing saved in the CLIs' own settings:
- **Claude:** `--mcp-config` (already `--strict-mcp-config`), `mcp__padsync` in `--allowedTools`, `MCP_TOOL_TIMEOUT` raised.
- **Codex:** `-c mcp_servers.padsync.*` overrides (they apply under `--ignore-user-config`), `tool_timeout_sec`, and `default_tools_approval_mode="approve"` since `codex exec` can't ask.
- **Gemini (agy):** no per-run MCP flag (`agy --settings` refuses `mcpServers`, and `agy mcp add` writes to the global `~/.gemini/config/mcp_config.json` whatever `GEMINI_HOME` says). It does read a workspace's `.agents/mcp_config.json`, so the bridge writes one into the lead's job folder (`harnessWorkspace` in `bridge/lib.ts`), and allows the tools for that run only with `--settings '{"permissions":{"allow":["mcp(padsync/*)"]}}'` (print mode can't ask, and denies). Your own Antigravity setup isn't changed; agy caches the tool list under `~/.gemini/antigravity-cli/mcp/padsync/`.

## 2. What the bridge enforces, whatever the lead asks

- **The setting** (`ai.subagents`, synced): which models on which logins, and each one's effort range. Unset: every model the chat offers on personal logins, at any effort; work logins (`*_work`) are off until you turn them on. An effort outside the range is moved to the nearest allowed one, and the reply says so.
- **Caps:** running at once per lead (default 3, up to 6) and started per reply (default 6, up to 12); per login (2) and per Mac (4) across all leads (`bridge.json` `subagents.perAccount` / `total`).
- **Plan limits:** a login at 98% or more of any window is refused, so the lead picks another.
- **Depth 1 and read-only:** sub-agents run with edits and code off, in a fresh temp folder holding copies of only the files the lead passed (inside its own folder), with no harness tools.
- **Endings:** when the lead's reply ends, sub-agents it didn't wait for are stopped; stopping the turn stops all of them; each times out after 20 minutes.

## 3. Cards, stops and background answers

Each sub-agent is a card (`Subtask` in `src/lib/chat-types.ts`): model, effort, status, the last
lines of progress, and its answer (cut at 20,000 characters; the lead gets 60,000). The bridge
posts changed cards to `POST /api/bridge/jobs/:id/subtasks` (stored in `job_subtasks`, the turn's
`updated_at` bumped so devices refetch even a finished turn) and heartbeats every 5 s while any run.
**Stop** on a card (`POST /api/jobs/:id/subtasks/:sub/cancel`) marks it; the next post answers with
its id and the bridge kills it.

`background: true` lets a sub-agent outlive the reply. When the last background one finishes, the
bridge posts their answers to `POST /api/bridge/jobs/:id/followup`, which adds a turn to the chat
with the same model and options (not spoken; `followup: true`) and `subagent-results.md` attached.
The lead reads them and tells you what changes. That turn can't start background sub-agents of its
own, so the chain ends there.

## Disagreements

When a sub-agent disagreed with the lead or another sub-agent on a point that matters, the lead ends
its reply with a ` ```padsync-differences ` block: for each point, the sentence of its reply it's
about (word for word), what each side said (`lead` or a task id such as `t1`), what it decided, and
what that rests on (`src/lib/differences.ts`). The chat hides the block, underlines those sentences
(dotted, amber), and lists the points under the reply; tapping a sentence opens its point, with each
side by model name. What a decision rests on is shown as its source, never a percentage: **In your
sources** (a quote in your files settles it, checked with `verify_quotes`) beats **Models agree**,
which beats **Unchecked**. A block still being written is hidden; one that doesn't parse shows
nothing; a dialogue never speaks it.

## 4. Beyond the chat

Flashcards (the cards chat), Q&A and dialogue are chat turns, so they get the same tools. The course
pipeline's concept-tree step has a recipe (`CONCEPTS_RECIPE` in `bridge/pipeline.ts`): one sub-agent
from another family lists the files' objectives, definitions and weeks without seeing the draft, and
the lead reconciles before writing `concepts.json`. Processing sources (many small calls) and the
study record don't use sub-agents. Deterministic checks (`checkUnits`, quote checks, positional
solution pairing) still run after the lead, whatever it decided.

## 5. Checks

- `tests/bridge-harness.test.ts`: the setting, caps, effort clamping, plan limits, stops from the lead and from padSync, background hand-back, the localhost endpoint and the MCP server over stdio.
- `tests/worker-api-chat.test.ts` ("sub-agents"): the claim carries the setting, cards on turns, stop relay, follow-up turns.
- `scripts/two-device/subagents.mjs` (`npm run check:devices`): cards on the Mac and the iPad, a stop on the iPad reaching the bridge, background cards and the follow-up turn on both.
- Real Claude, Codex and Gemini (agy) leads were run by hand against these tools with a fake sub-agent.

Not done yet: an eval on one or two real courses comparing the concept tree with and without its
recipe before trusting it.
