---
name: cf-usage
description: Pull padSync's real Cloudflare usage (Worker requests and CPU, Durable Object requests and GB-s, SQLite rows, R2) for a period, project it to a month, price it against the $5 Workers Paid plan and the user's $10 hard cap, compare it with the previous period, and set it beside the app's own forecast for each sync preset. Use when the user asks about usage, cost, billing, limits, "can we afford to make it faster", "what will we hit at this pace", or the % change since a change shipped.
---

# Cloudflare usage and cost

```bash
U=.claude/skills/cf-usage/scripts/cf-usage.mjs
node $U                                   # the last 7 full days, projected to a month
node $U --since 2026-12-01 --compare      # a period and the one of the same length before it
node $U --days 14 --preset fast           # what-if: the Fast preset's forecast beside today's real usage
```

The script is read-only. It uses the `cf` CLI's login (`cf auth whoami` refreshes it) or `CLOUDFLARE_API_TOKEN`, and queries the GraphQL Analytics API for account `33424dd5…` (worker `padsync-sync`, durable object `SyncRoom`, bucket `padsync-files`). If it says you aren't signed in, ask the user to run `cf auth login`. Per the user's instructions, use the `cf` CLI for Cloudflare, not wrangler.

## Reading it

- `month.rows`: each resource's projected monthly use, its share of the included amount and any overage cost, the closest limit first. `month.cost` includes the $5 base. The user's hard cap is $10.
- Billed **Durable Object requests** count incoming WebSocket messages at 20:1. That is the usual limit for padSync, driven by the sync presets (`src/lib/sync-policy.ts`) and modelled in `src/lib/usage-forecast.ts`.
- `changePct`: the change against the previous period when `--compare` is given. Name what changed in between (deploys, presets, more devices) before attributing it.
- `forecast`: the app's model for Saver, Balanced and Fast (what Settings → Performance shows). `whatIf` sets one preset beside the real numbers. The model assumes 4 study hours a day, so compare shapes, not exact figures.

## Answering

Lead with the projected monthly cost against the $5 base and $10 cap, and the closest limit with its percentage. For "can we afford faster sync?", give the preset forecast's share of the limit and the real headroom. Prices in `PRICING` were read on 2026-12-02. Re-check `developers.cloudflare.com/{workers,durable-objects,r2}/platform/pricing` before quoting overage money. If the real usage and the model disagree a lot, say so, and suggest updating `STUDY` or the constants in `usage-forecast.ts`.
