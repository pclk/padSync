// Ephemeral, isolated iOS Simulator allocation so multiple agents / worktrees can run
// ios-unit, native-web, native-harness, and upgrade tests in parallel on the same Mac without
// terminating or overwriting each other's simulator or app installation.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

const CLONE_PREFIX = "padsync-test-";

function simctl(...args) {
  return execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function listDevices() {
  return JSON.parse(simctl("list", "devices", "available", "-j")).devices;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Delete any ephemeral clones left behind by dead processes. */
export function reapStaleSimulators() {
  try {
    const devices = listDevices();
    for (const list of Object.values(devices)) {
      for (const d of list) {
        const m = /^padsync-test-(\d+)-/.exec(d.name);
        if (!m) continue;
        const pid = Number(m[1]);
        if (pid && !pidAlive(pid)) {
          try { simctl("shutdown", d.udid); } catch { /* already shut down */ }
          try { simctl("delete", d.udid); } catch { /* already gone */ }
        }
      }
    }
  } catch { /* best-effort */ }
}

/** Find the preferred base iPad simulator descriptor (never a temporary clone). */
function baseSimulatorInfo() {
  const devices = listDevices();
  for (const runtime of Object.keys(devices).filter((r) => r.includes("iOS")).sort().reverse()) {
    const ipads = devices[runtime].filter((d) => d.name.startsWith("iPad") && !d.name.startsWith(CLONE_PREFIX));
    // Prefer iPad Pro 13-inch (matching verify-rules.json & AccessibilityUITests layout) first.
    const ipad = ipads.find((d) => /Pro 13/.test(d.name) && d.state === "Shutdown")
      ?? ipads.find((d) => /Pro 13/.test(d.name))
      ?? ipads.find((d) => /Pro/.test(d.name) && d.state === "Shutdown")
      ?? ipads.find((d) => /Pro/.test(d.name))
      ?? ipads[0];
    if (ipad) return { ...ipad, runtime };
  }
  throw new Error("No iPad simulator: install one in Xcode, or set SIMULATOR_ID.");
}

/** Find the preferred base iPad simulator UDID (never a temporary clone). */
export function baseSimulator() {
  if (process.env.SIMULATOR_ID) return process.env.SIMULATOR_ID;
  return baseSimulatorInfo().udid;
}

/**
 * Allocates an isolated simulator for this process (cloned from a Shutdown base iPad simulator,
 * or freshly created with `simctl create` if the base is currently Booted by another agent/user).
 * If SIMULATOR_ID is explicitly set, uses it directly without cloning or deleting.
 */
export function acquireSimulator(tag = "run") {
  if (process.env.SIMULATOR_ID) {
    return { udid: process.env.SIMULATOR_ID, ephemeral: false, release() {} };
  }
  reapStaleSimulators();
  const base = baseSimulatorInfo();
  const name = `${CLONE_PREFIX}${process.pid}-${tag}-${crypto.randomBytes(3).toString("hex")}`;
  let udid;
  if (base.state === "Shutdown") {
    try {
      udid = simctl("clone", base.udid, name).trim();
    } catch {
      udid = simctl("create", name, base.deviceTypeIdentifier, base.runtime).trim();
    }
  } else {
    udid = simctl("create", name, base.deviceTypeIdentifier, base.runtime).trim();
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { simctl("shutdown", udid); } catch { /* already shut down */ }
    try { simctl("delete", udid); } catch { /* already deleted */ }
  };
  return { udid, name, ephemeral: true, release };
}
