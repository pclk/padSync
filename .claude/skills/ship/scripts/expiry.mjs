#!/usr/bin/env node
// Which installed builds are about to stop opening. Free-team signatures last 7 days; this warns
// from day 5 (or when the recorded profile expires within 2 days).
//
//   node .claude/skills/ship/scripts/expiry.mjs [--warn-days 2]
//
// Reads ~/.padsync/installs.json (written by install.mjs). Devices installed some other way (Xcode's
// Run button) aren't known; install once through install.mjs to track them.

import { emit, parseArgs, readState } from "../../_lib/padsync.mjs";

const DAY = 86_400_000;

/** Pure (tested): each install's status at `now`. */
export function expiryOf(installs, now = Date.now(), warnDays = 2) {
  return Object.entries(installs).map(([udid, i]) => {
    const expires = i.expires ? Date.parse(i.expires) : Date.parse(i.at) + 7 * DAY;
    const left = (expires - now) / DAY;
    const status = left <= 0 ? "expired" : left <= warnDays ? "soon" : "ok";
    return { udid, name: i.name, model: i.model, installedAt: i.at, sha: i.sha, expires: new Date(expires).toISOString(), daysLeft: Math.round(left * 10) / 10, status };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs();
  const rows = expiryOf(readState("installs.json", {}), Date.now(), Number(a["warn-days"] ?? 2));
  const due = rows.filter((r) => r.status !== "ok");
  emit({
    ok: due.length === 0,
    steps: rows.map((r) => ({ name: `${r.model} "${r.name}"`, ok: r.status === "ok", detail: `${r.status}, ${r.daysLeft} days left (installed ${r.installedAt.slice(0, 10)}, ${r.sha})` })),
    installs: rows,
    next: due.map((r) => `node .claude/skills/ship/scripts/install.mjs --device ${r.udid}`),
    needsUser: rows.length ? [] : ["No installs recorded yet; the next install through install.mjs starts tracking."],
  });
}
