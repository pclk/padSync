// One verifier-owned iPad per Mac user. Never borrow a personal iPad as the
// default test target, even when another checkout is already using the pool.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hostLock, stateDir } from "../host-lock.mjs";

const name = "padSync verification";
const record = path.join(stateDir, "verification-ipad");
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const listDevices = () => JSON.parse(simctl("list", "devices", "available", "-j")).devices;

function baseSimulatorInfo(devices) {
  for (const runtime of Object.keys(devices).filter((r) => r.includes("iOS")).sort().reverse()) {
    const ipads = devices[runtime].filter((d) => d.name.startsWith("iPad"));
    const ipad = ipads.find((d) => /Pro 13/.test(d.name)) ?? ipads.find((d) => /Pro/.test(d.name)) ?? ipads[0];
    if (ipad) return { ...ipad, runtime };
  }
  throw new Error("No iPad simulator: install one in Xcode, or set SIMULATOR_ID.");
}

// The interactive profiler still selects a regular simulator.
export function baseSimulator() {
  return process.env.SIMULATOR_ID || baseSimulatorInfo(listDevices()).udid;
}

function managedDevice() {
  const devices = listDevices();
  const base = baseSimulatorInfo(devices);
  const saved = existsSync(record) && readFileSync(record, "utf8").trim();
  const match = devices[base.runtime].find((d) => d.udid === saved && d.name === name && d.deviceTypeIdentifier === base.deviceTypeIdentifier);
  if (match) return match.udid;
  const udid = simctl("create", name, base.deviceTypeIdentifier, base.runtime).trim();
  writeFileSync(record, udid, { mode: 0o600 });
  return udid;
}

// A suite owns the lock while its sequential child scenarios borrow the UDID.
// Direct invocations and explicit SIMULATOR_IDs also queue, but only the managed
// device is shut down. A caller-selected device keeps its existing lifecycle.
export async function acquireSimulator(explicit = process.env.SIMULATOR_ID) {
  if (explicit && explicit === process.env.PADSYNC_SIMULATOR_LEASE) {
    return { udid: explicit, release() {} };
  }
  const unlock = await hostLock("simulator");
  try {
    const udid = explicit || managedDevice();
    let released = false;
    return {
      udid,
      release() {
        if (released) return;
        released = true;
        try {
          if (!explicit) simctl("shutdown", udid);
        } catch (error) {
          if (!/Shutdown/.test(String(error.stderr))) console.warn("Simulator shutdown failed", error.message);
        } finally {
          unlock();
        }
      },
    };
  } catch (error) {
    unlock();
    throw error;
  }
}

export const simulatorEnv = ({ udid }) => ({ SIMULATOR_ID: udid, PADSYNC_SIMULATOR_LEASE: udid });
