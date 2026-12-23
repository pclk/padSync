// The queue for heavy work. Every worktree of this Mac user (including temporary merge checkouts)
// shares these locks, so many threads can work at once without overloading the Mac.
//
// - hostLock(name): one holder at a time.
// - hostSlot(lane): one of the lane's slots. A lane's first job always starts. Another one starts only
//   when the Mac has the CPU, memory and disk for it, so the slots are a cap, not a target.
// - `node host-lock.mjs <lane> -- command…` runs a command in a slot (apple-build.sh does).
//
// To change the limits for every worktree at once, write ~/.padsync/limits.json. For example,
// {"simulator": 1, "apple-build": 2, "cpu": 70}. One slot everywhere is the old one-at-a-time queue.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export const stateDir = path.join(os.homedir(), ".padsync");

/** Slots in each lane, and what one more job takes at its busiest (measured on the 18-core, 24 GB Mac). */
export const LANES = {
  // One iPad booting and testing takes the CPU past 90% and memory into swap, and tests that wait a
  // fixed time then fail. A second slot has an iPad of its own ready, for a Mac with more memory.
  simulator: { slots: 1, cores: 10, gb: 5 },
  "browser-checks": { slots: 3, cores: 3, gb: 2 },
  "apple-build": { slots: 3, cores: 4, gb: 2.5 },
  vitest: { slots: 3, cores: 4, gb: 2 },
  // Typecheck, lint, web build: seconds each, so they only have a cap.
  quick: { slots: 4 },
};
/** An extra job must leave the CPU under `cpu`%, `memory`% of memory available and `disk` GB free. */
const HEADROOM = { cpu: 80, memory: 25, disk: 15 };
/** After an extra job starts, nothing else extra does until its own load shows up in the numbers. */
const SETTLE_MS = Number(process.env.PADSYNC_HOST_LOCK_SETTLE_MS ?? 15_000);
const SAMPLE_MS = Number(process.env.PADSYNC_HOST_LOCK_SAMPLE_MS ?? 3000);
const RETRY_MS = Number(process.env.PADSYNC_HOST_LOCK_RETRY_MS ?? 2000);

/** The limits in force: the ones above, with the owner's changes from limits.json (pure, tested). */
export function limitsFrom(text) {
  let mine = {};
  try { mine = JSON.parse(text) ?? {}; } catch { /* none, or not JSON: the defaults */ }
  const number = (key, fallback) => (Number.isFinite(mine[key]) ? mine[key] : fallback);
  return {
    slots: Object.fromEntries(Object.entries(LANES).map(([lane, { slots }]) => [lane, Math.max(1, Math.floor(number(lane, slots)))])),
    ...Object.fromEntries(Object.entries(HEADROOM).map(([key, value]) => [key, number(key, value)])),
  };
}
const limits = () => {
  let text = "";
  try { text = readFileSync(path.join(stateDir, "limits.json"), "utf8"); } catch { /* the defaults */ }
  return limitsFrom(text);
};

/** Why another `job` doesn't fit beside `now`, or null when it does (pure, tested). A `memory` limit of 0 is no limit. */
export function shortOf(now, job, limit) {
  if (now.cpu + (100 * job.cores) / now.cores > limit.cpu) return `the CPU is ${Math.round(now.cpu)}% busy`;
  if (limit.memory && now.pressure > 1) return "macOS says memory is short";
  if (limit.memory && now.memory - (100 * job.gb) / now.gb < limit.memory) return `${Math.round((now.memory * now.gb) / 100)} GB of memory is available`;
  if (now.disk < limit.disk) return `${Math.round(now.disk)} GB of disk is free`;
  return null;
}

const cpuTimes = () => os.cpus().reduce((sum, { times }) => {
  for (const [kind, ms] of Object.entries(times)) { sum.all += ms; if (kind !== "idle") sum.busy += ms; }
  return sum;
}, { all: 0, busy: 0 });

async function machine(signal) {
  const from = cpuTimes();
  await wait(SAMPLE_MS, undefined, { signal });
  const to = cpuTimes();
  const [memory, pressure] = execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8" }).trim().split("\n").map(Number);
  const disk = statfsSync(stateDir);
  return {
    cpu: (100 * (to.busy - from.busy)) / Math.max(1, to.all - from.all), cores: os.cpus().length,
    memory, pressure, gb: os.totalmem() / 2 ** 30, disk: (disk.bavail * disk.bsize) / 2 ** 30,
  };
}

// On macOS lockf in descriptor mode spins at one full core under contention.
// Ask the developer tools' Python for BSD flocks on the inherited descriptors.
// A lock belongs to the shared open file description, so it outlives Python.
// Closing our descriptor, even on a crash, releases it. Never unlink a queued lock.
const FLOCK = `
import fcntl, sys, time
mode, fds = sys.argv[1], range(3, 3 + int(sys.argv[2]))
def take(fd):
    try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError: return False
    return True
if mode == "all":
    for fd in fds: fcntl.flock(fd, fcntl.LOCK_EX)
else:
    free = [fd for fd in fds if take(fd)]
    while mode == "any" and not free:
        time.sleep(0.3)
        free = [fd for fd in fds if take(fd)]
    for fd in free[mode == "any":]: fcntl.flock(fd, fcntl.LOCK_UN)
    print(free[0] - 3 if free else -1, len(fds) - len(free))
`;
/** "all": waits for every one. "any": waits for one, resolves [which, how many others are held]. "busy": only counts. */
async function flock(mode, fds, signal) {
  const child = spawn("/usr/bin/python3", ["-IS", "-c", FLOCK, mode, String(fds.length)], { stdio: ["ignore", "pipe", "inherit", ...fds], signal });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  const [code, killed] = await once(child, "close");
  if (code !== 0) throw new Error(`Cannot take a lock (${killed ?? code})`);
  return out.trim().split(" ").map(Number);
}

const open = (name) => {
  mkdirSync(stateDir, { recursive: true });
  return openSync(path.isAbsolute(name) ? name : path.join(stateDir, name + ".lock"), "a", 0o600);
};

const sayWaiting = (label) => setTimeout(() => { if (label) console.error(`Waiting for another padSync ${label} run…`); }, 2000);

// Aborting `signal` leaves the queue at once. `label` names it in the waiting message (null: none).
export async function hostLock(name, { signal, label = name } = {}) {
  const fd = open(name);
  const waiting = sayWaiting(label);
  try {
    await flock("all", [fd], signal);
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  } finally {
    clearTimeout(waiting);
  }
}

/**
 * Takes one of the lane's slots; resolves the function that gives it back, with its number as `.slot`.
 * `alone` takes all of them, for a measurement that another job would spoil.
 *
 * The first slot is the lock every older checkout uses, so theirs count too. Waiters queue on a lock of
 * their own, and only the one at its head looks for a slot. It keeps that place until it has started.
 */
export async function hostSlot(lane, { signal, alone = process.env.PADSYNC_ALONE === "1" } = {}) {
  const limit = limits();
  const job = LANES[lane];
  const slots = Array.from({ length: limit.slots[lane] }, (_, i) => open(i ? `${lane}.${i + 1}` : lane));
  const close = (fds) => { for (const fd of fds) closeSync(fd); };
  let leaveQueue;
  const waiting = sayWaiting(lane);
  try {
    leaveQueue = await hostLock(`${lane}.queue`, { signal, label: null });
    if (alone) {
      await flock("all", slots, signal);
      return Object.assign(() => close(slots.splice(0)), { slot: 0 });
    }
    const [slot, others] = await flock("any", slots, signal);
    clearTimeout(waiting);
    if (others && job.gb) await headroom(lane, job, limit, slots.filter((_, i) => i !== slot), signal);
    const [mine] = slots.splice(slot, 1);
    close(slots.splice(0));
    return Object.assign(() => close([mine]), { slot });
  } catch (error) {
    close(slots);
    throw error;
  } finally {
    clearTimeout(waiting);
    leaveQueue?.();
  }
}

/** Waits until another job fits on the Mac, or until the lane's others are done and this one is its first. */
async function headroom(lane, job, limit, others, signal) {
  let said = "";
  while (true) {
    // One look at a time across the lanes, or two jobs would both take the same free memory.
    const next = await hostLock("headroom", { signal, label: null });
    let short;
    try {
      short = shortOf(await machine(signal), job, limit);
    } catch (error) {
      next();
      throw error;
    }
    if (!short) {
      setTimeout(next, SETTLE_MS).unref();
      return;
    }
    next();
    if (!said) console.error(said = `Waiting to start another ${lane} job: ${short}`);
    if (!(await flock("busy", others, signal))[1]) return;
    await wait(RETRY_MS, undefined, { signal });
  }
}

// Two lanes for device checks, so a 20-second browser check never waits behind a
// ten-minute iPad run. A batch with both keeps its simulator slot for its browser
// checks. Take only one lane. Checkouts from before the lanes hold both locks,
// simulator first, which takes the first slot of each.
async function lane(name, options) {
  const { SIMULATOR_ID, PADSYNC_SIMULATOR_LEASE } = process.env;
  if (SIMULATOR_ID && SIMULATOR_ID === PADSYNC_SIMULATOR_LEASE) return () => {};
  if (process.platform !== "darwin") return () => {};
  return hostSlot(name, options);
}
export const simulatorLane = async (options) => lane("simulator", options);

/** `base`: the Worker the checks run against, when others may use it too (null for one of their own). */
export async function browserLane({ base = process.env.BASE ?? "http://localhost:8787", ...options } = {}) {
  // Two batches in one room would see each other's edits.
  const room = base && process.platform === "darwin" ? await hostLock(`room-${new URL(base).port || "web"}`, { ...options, label: `browser-checks (on ${base})` }) : null;
  try {
    const release = await lane("browser-checks", options);
    return () => { release(); room?.(); };
  } catch (error) {
    room?.();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------

/** The folder a build writes to: two builds in one would corrupt it (pure, tested). */
export function buildFolder(args, cwd) {
  const after = (flag) => args[args.indexOf(flag) + 1];
  if (args.includes("-derivedDataPath")) return path.resolve(cwd, after("-derivedDataPath"));
  if (args.includes("--scratch-path")) return path.resolve(cwd, after("--scratch-path"));
  if (args.includes("--package-path")) return path.resolve(cwd, after("--package-path"));
  return cwd;
}

if (import.meta.main) {
  const [name, dashes, command, ...args] = process.argv.slice(2);
  if (!LANES[name] || dashes !== "--" || !command) {
    console.error(`Usage: host-lock.mjs <${Object.keys(LANES).join("|")}> -- command…`);
    process.exit(2);
  }
  const queue = new AbortController();
  const { signal } = queue;
  let child;
  // Queued: leave the queue. Running: the command decides.
  for (const kill of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(kill, () => (child ? child.kill(kill) : queue.abort()));
  try {
    // Always in this order, so no two builds can wait for each other. Exiting gives them all back.
    if (name === "apple-build") {
      // Mac tests open the app, and two would cover each other's window.
      if (args.includes("PadSyncMac") && args.some((a) => /^test(-without-building)?$/.test(a))) await hostLock("mac-window", { signal });
      const folder = createHash("sha256").update(buildFolder(args, process.cwd())).digest("hex").slice(0, 16);
      await hostLock(path.join(os.tmpdir(), `padsync-build-${folder}.lock`), { signal, label: "build in this folder's" });
    }
    await hostSlot(name, { signal });
    child = spawn(command, args, { stdio: "inherit" });
    const [code, killed] = await once(child, "exit");
    process.exit(code ?? 128 + os.constants.signals[killed]);
  } catch (error) {
    if (!signal.aborted) console.error(error.message);
    process.exit(1);
  }
}
