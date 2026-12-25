import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { command, probe, verify } from "../../quality-report/scripts/collect.mjs";
import { save } from "../../quality-report/scripts/history.mjs";

// The check covers the invariant. A student also tries the goal without a selector script.
export const journeys = [
  [
    "lecture",
    "dev:pipeline-workspace",
    "Prepare for class. Inspect a draft, publish a lesson and find the material on the tablet.",
  ],
  [
    "writing",
    "dev:ink",
    "Draw and erase on the tablet. Zoom, select a stroke and move it. Check the Mac for missing or duplicate ink.",
  ],
  [
    "math",
    "dev:subagents",
    "Ask for a check without an answer. Verify the selected context, cancel and retry while the other screen stays open.",
  ],
  [
    "follow",
    "dev:check",
    "Scroll to a different page and confirm the Mac follows the tablet and sends the visible page to chat.",
  ],
  [
    "offline",
    "dev:course-offline",
    "Download materials, disconnect, write offline and reconnect. Confirm the edit arrives exactly once.",
  ],
  [
    "commute",
    "dev:cards",
    "Review and undo a card on a disconnected phone. Restore the network and compare the Mac queue.",
  ],
  [
    "revise",
    "dev:course-refresh",
    "Refresh one lesson with supplementary material. Check that ink stays with its concept and the original is recoverable.",
  ],
  [
    "quota",
    "pipeline-fallback",
    "Interrupt processing at a provider limit. Resume with the next model and look for repeated or missing work.",
  ],
];

export function planJourney(day) {
  const [key, check, goal] = journeys[Math.floor(Date.parse(day + "T00:00:00Z") / 86400000) % journeys.length];
  return { key, check, goal };
}

export async function collect(run) {
  const j = planJourney(run.day);
  const shots = join(run.dir, "shots");
  mkdirSync(shots, { recursive: true });
  const failures = [];
  const test =
    j.check === "pipeline-fallback" || (j.key === "revise" && !existsSync("scripts/two-device/course-refresh.mjs"));
  const args = test
    ? ["node_modules/.bin/vitest", "run", "tests/" + j.check.replace("dev:", "") + ".test.ts"]
    : verify(j.check);
  save(join(run.dir, "journey.json"), { ...j, args });
  try {
    await command(run.dir, "scenario", args, { SHOTS: shots });
  } catch (e) {
    failures.push(e.message);
  }
  return {
    ...j,
    failures,
    scripted: test ? "unit" : "two signed-in web clients",
    summary: `${j.key} · ${args.at(-1)} · ${failures.length ? failures[0] : "passed"}`,
  };
}

// The agent writes a new path based on the observed UI. Run it in a new private room.
export async function explore(run) {
  return command(run.dir, "explore", probe(".claude/skills/student-journey/scripts/explore.mjs", run.dir));
}
