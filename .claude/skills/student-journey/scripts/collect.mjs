import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { command, probe, verify, recoverSetup } from "../../quality-report/scripts/collect.mjs";
import { changedFiles, rotate } from "../../quality-report/scripts/rotation.mjs";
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
  [
    "switch",
    "dev:resume",
    "With the Mac following, switch the iPad from Vectors to Matrices. Resume on Mac and check the page and chat context, then return to Vectors.",
  ],
  [
    "handoff",
    "dev:subagents",
    "Cancel a simulated in-flight answer on one device and continue on another. Verify one continuation, no stale output and the same history after reload.",
  ],
  [
    "concurrent",
    "dev:course-offline",
    "Disconnect the tablet, edit the same notebook on both devices, reconnect and check both edits after reload. Undo only the local edit.",
  ],
  [
    "recovery",
    "dev:pipeline-workspace",
    "Interrupt a simulated course job after partial progress. Resume from the last saved step and check for duplicated pages, lost progress and stale controls.",
  ],
  [
    "multitask",
    "dev:cards",
    "Review and undo a card on the phone while annotating its notebook on iPad. Check the Mac receives both changes and the iPad stays on its page.",
  ],
];

const areas = {
  lecture: /publish|sources|workspace/i,
  writing: /stroke|canvas|ink|eraser/i,
  math: /math|agent/i,
  follow: /presence|sidepanel|follow/i,
  offline: /offline|pack/i,
  commute: /phone|deck/i,
  revise: /refresh|lesson/i,
  quota: /fallback|quota|usage/i,
  switch: /notebook|resume/i,
  handoff: /chat|dialogue|subtask/i,
  concurrent: /sync|conflict|reconnect/i,
  recovery: /pipeline|job|process/i,
  multitask: /cards|review/i,
};
export function planJourney(day, history = [], files = []) {
  const options = journeys.map(([key, check, goal]) => ({
    key,
    check,
    goal,
    changed: files.filter((p) => areas[key].test(p)).slice(0, 5),
  }));
  const last = history[0]?.evidence;
  return rotate(options, day, last?.rotation ?? (last ? [last.key] : []), (o) => o.changed.length);
}

export async function collect(run, history) {
  const j = planJourney(
    run.day,
    run.lastAttempt?.rotation ? [{ evidence: run.lastAttempt }] : history,
    changedFiles(history, run.revision),
  );
  const shots = join(run.dir, "shots");
  mkdirSync(shots, { recursive: true });
  const failures = [],
    recoveries = [];
  const test =
    j.check === "pipeline-fallback" || (j.key === "revise" && !existsSync("scripts/two-device/course-refresh.mjs"));
  const args = test
    ? ["node_modules/.bin/vitest", "run", "tests/" + j.check.replace("dev:", "") + ".test.ts"]
    : verify(j.check);
  save(join(run.dir, "journey.json"), { ...j, args });
  try {
    const attempt = () => command(run.dir, "scenario", args, { SHOTS: shots });
    if (test) await attempt();
    else await recoverSetup(run.dir, "scenario", recoveries, attempt);
  } catch (e) {
    failures.push(e.message);
  }
  return {
    ...j,
    failures,
    recoveries,
    scripted: test ? "unit" : "two signed-in web clients",
    summary: `${j.key} · ${args.at(-1)} · ${failures.length ? failures[0] : "passed"}`,
  };
}

// The agent writes a new path based on the observed UI. Run it in a new private room.
export async function explore(run) {
  return command(run.dir, "explore", probe(".claude/skills/student-journey/scripts/explore.mjs", run.dir));
}
