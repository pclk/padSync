// A verifier-owned simulator for each slot of the simulator lane (host-lock.mjs). Never install
// over a personal device by default, even for screenshots or profiling.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { hostLock, simulatorLane, stateDir } from "../host-lock.mjs";

const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const listDevices = () => JSON.parse(simctl("list", "devices", "available", "-j")).devices;

// Older worktrees create padsync-test-<pid>-<tag>-<nonce> before booting.
// They don't hold our lock. Let a live owner finish, never touch its clone.
function liveClone(device) {
  const match = /^padsync-test-([1-9]\d*)-.+-[a-f0-9]{6}$/.exec(device.name);
  if (!match) return false;
  try { process.kill(Number(match[1]), 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

async function waitForLegacyRuns(signal) {
  let devices = listDevices();
  let warned = false;
  while (Object.values(devices).flat().some(liveClone)) {
    if (!warned) console.error("Waiting for an older padSync simulator run. Use sim-suite.mjs -- for older worktrees.");
    warned = true;
    await wait(2000, undefined, { signal });
    devices = listDevices();
  }
  return devices;
}

/**
 * The installed device a slot's own simulator copies: the model the checks are written for, on the newest iOS that
 * has it. Xcode gives some devices a runtime to themselves, so the newest one can hold only an iPhone Duo, whose
 * two displays `simctl io screenshot` won't choose between.
 */
export function baseDevice(devices, kind) {
  const models = Object.keys(devices).filter((r) => r.includes("iOS")).sort().reverse()
    .flatMap((runtime) => devices[runtime].filter((d) => d.name.startsWith(kind)).map((d) => ({ runtime, name: d.name, type: d.deviceTypeIdentifier })));
  const preferred = kind === "iPad" ? /Pro 13/ : /18 Pro/;
  return models.find((d) => preferred.test(d.name)) ?? models.find((d) => /Pro/.test(d.name)) ?? models[0];
}

function managedDevice(devices, kind, slot) {
  const nth = slot ? ` ${slot + 1}` : "";
  const name = (kind === "iPad" ? "padSync verification" : "padSync verification phone") + nth;
  const record = path.join(stateDir, "verification-" + kind.toLowerCase() + nth.replace(" ", "-"));
  const saved = existsSync(record) && readFileSync(record, "utf8").trim();
  const base = baseDevice(devices, kind);
  if (!base) throw new Error(`No ${kind} simulator installed in Xcode.`);
  const match = devices[base.runtime].find((d) => d.udid === saved && d.name === name && d.deviceTypeIdentifier === base.type);
  if (match) return match.udid;
  const udid = simctl("create", name, base.type, base.runtime).trim();
  writeFileSync(record, udid, { mode: 0o600 });
  return udid;
}

function shutdown(udid) {
  try { simctl("shutdown", udid); }
  catch (error) {
    if (!/current state: Shutdown/i.test(String(error.stderr))) throw error;
  }
}

// A suite owns the slot while its sequential child scenarios borrow the UDID.
// Explicit devices queue too, but the caller keeps control of their lifecycle.
// `alone` takes every slot, for measurements another simulator would spoil.
export async function acquireSimulator(explicit = process.env.SIMULATOR_ID, { signal, alone } = {}) {
  const borrowed = explicit && explicit === process.env.PADSYNC_SIMULATOR_LEASE;
  if (!borrowed && process.env.SIMULATOR_ID && process.env.SIMULATOR_ID === process.env.PADSYNC_SIMULATOR_LEASE) {
    throw new Error("A nested simulator command must use the device held by its suite");
  }
  const unlock = borrowed ? null : await simulatorLane({ signal, alone });
  let unlockDevice;
  try {
    const slot = unlock?.slot ?? 0;
    const devices = borrowed ? null : await waitForLegacyRuns(signal);
    const udid = explicit || managedDevice(devices, "iPad", slot);
    // Two runs can name the same device, or one can name another slot's.
    if (unlock && process.platform === "darwin") unlockDevice = await hostLock(`device-${udid}`, { signal });
    let owned = explicit ? null : udid;
    let released = false;
    return {
      udid,
      // A screenshot tour finishes the iPad shots before starting its phone.
      // Keep the same lock and Worker room across the handoff.
      switchToPhone() {
        if (released) throw new Error("Simulator lease already released");
        if (owned) shutdown(owned);
        owned = managedDevice(listDevices(), "iPhone", slot);
        return owned;
      },
      // Free the device's memory but keep the lane for the batch's browser checks.
      stopDevice() {
        const device = owned;
        owned = null;
        try {
          if (device) shutdown(device);
        } catch (error) {
          console.warn("Simulator shutdown failed", error.message);
        }
      },
      release() {
        if (released) return;
        released = true;
        try {
          this.stopDevice();
        } finally {
          unlockDevice?.();
          unlock?.();
        }
      },
    };
  } catch (error) {
    unlockDevice?.();
    unlock?.();
    throw error;
  }
}

export const simulatorEnv = ({ udid }) => ({ SIMULATOR_ID: udid, PADSYNC_SIMULATOR_LEASE: udid });
