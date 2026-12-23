#!/usr/bin/env node
// Builds the native iOS app and installs it on a physical iPad or iPhone, then launches it.
//
//   node .claude/skills/ship/scripts/install.mjs --device ipad|iphone|<name>|<udid> [--config Debug|Release]
//        [--no-build] [--no-launch] [--wait-unlock 120]
//   node .claude/skills/ship/scripts/install.mjs --list         # the devices devicectl sees, as JSON
//
// Failures are sorted into types with a one-line fix (see FAILURES); a locked device is retried
// every 10 s until --wait-unlock seconds pass. Each install is recorded in ~/.padsync/installs.json
// with its provisioning profile's expiry date, which expiry.mjs reads.

import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { cap, config, devices, emit, git, parseArgs, pickDevice, readState, REPO, run, wait, writeState } from "../../_lib/padsync.mjs";
import { copyLocalFiles, mainCheckout } from "../../_lib/worktree.mjs";

/** Failure types, most specific first. `retry`: worth retrying on its own after a pause. Pure data (tested). */
export const FAILURES = [
  { type: "LOCKED", re: /device (is|was) (locked|not, or could not be, unlocked)|passcode protected|DeviceLocked|unlock (the|your) device|kAMDMobileImageMounterDeviceLocked|0xe80000e2/i, retry: true,
    fix: (d) => `Unlock ${d} and keep it awake; retrying automatically.` },
  { type: "NO_SPACE", re: /not enough (free )?space|insufficient (storage|space)|No space left|kAMDNoSpaceError|0xe8000003/i,
    fix: (d) => `${d} is out of storage: free some space (Settings → General → iPhone/iPad Storage), then run again.` },
  { type: "PROFILE_EXPIRED", re: /profile has expired|provisioning profile .{0,80}expired|certificate has expired|0xe8008018/i,
    fix: () => "The free-team signature expired (7 days). Rebuilding with -allowProvisioningUpdates renews it; run again without --no-build." },
  { type: "UNTRUSTED_DEVELOPER", re: /not been explicitly trusted|Untrusted Developer|invalid code signature, inadequate entitlements|0xe8008015|security policy/i,
    fix: (d) => `On ${d}: Settings → General → VPN & Device Management → your Apple ID → Trust. Then run again with --no-build.` },
  { type: "APP_LIMIT_DEVICE", re: /maximum number of (installed )?apps for free development profiles|0xe80080ff/i,
    fix: (d) => `${d} already has 3 side-loaded apps from the free team: delete one you don't need, then run again.` },
  { type: "APP_ID_LIMIT", re: /maximum App ID limit|limited number of App IDs|App ID limit/i,
    fix: () => "The free team made 10 App IDs this week. Wait for the oldest to age out (7 days), or reuse an existing bundle id in ios/Config/Local.xcconfig." },
  { type: "DEVELOPER_MODE", re: /Developer Mode (is )?(disabled|off)|developerModeStatus.{0,10}disabled/i,
    fix: (d) => `On ${d}: Settings → Privacy & Security → Developer Mode → on (it restarts).` },
  { type: "SIGNING", re: /No Account for Team|requires a development team|No profiles for|Signing for .{0,60} requires|doesn't include the .{0,60} entitlement/i,
    fix: () => "Signing isn't set up: open Xcode → Settings → Accounts, sign in, and check DEVELOPMENT_TEAM in ios/Config/Local.xcconfig." },
  { type: "DEVICE_UNAVAILABLE", re: /Unable to find a (device|destination)|device (is )?(not )?(available|connected)|could not (connect|establish)|tunnel|CoreDeviceError.{0,20}(1000|4000)|timed out|is busy: Preparing/i, retry: true,
    fix: (d) => `${d} isn't reachable: plug it in with USB (or keep it unlocked on the same Wi-Fi), then run again. If it persists: Xcode → Window → Devices and Simulators.` },
];

/** The failure type for a build/install/launch output, or BUILD_FAILED / UNKNOWN. Pure (tested). */
export function classifyFailure(text, deviceName = "the device") {
  for (const f of FAILURES) if (f.re.test(text)) return { type: f.type, retry: !!f.retry, fix: f.fix(deviceName) };
  if (/\*\* BUILD FAILED \*\*|error: /.test(text)) {
    const errors = [...new Set(text.split("\n").filter((l) => /\berror: /.test(l)).map((l) => l.trim()))].slice(0, 8);
    return { type: "BUILD_FAILED", retry: false, fix: "The build failed; fix the compile errors listed.", errors };
  }
  return { type: "UNKNOWN", retry: false, fix: "Unrecognised failure; read the log." };
}

/** Reads ExpirationDate (and team) from the built app's embedded profile. */
async function profileOf(appPath) {
  const prof = path.join(appPath, "embedded.mobileprovision");
  if (!existsSync(prof)) return null;
  const r = await run("security", ["cms", "-D", "-i", prof], { quiet: true });
  if (r.code !== 0) return null;
  const exp = /<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/.exec(r.stdout)?.[1] ?? null;
  const name = /<key>Name<\/key>\s*<string>([^<]+)<\/string>/.exec(r.stdout)?.[1] ?? null;
  return { expires: exp, profile: name };
}

/** Below this much life left, a cached profile is set aside before a build so Xcode fetches a new one. */
export const RENEW_BELOW_MS = 2 * 24 * 3600_000;

/**
 * Xcode keeps signing with a cached free-team profile until it has expired, so a build an hour
 * before expiry installs an app that stops opening an hour later. padSync's cached profiles
 * (app, widget, share extension) with under RENEW_BELOW_MS left are moved to
 * ~/.padsync/old-profiles, and the build's -allowProvisioningUpdates fetches fresh 7-day ones.
 */
async function setAsideExpiringProfiles(now = Date.now()) {
  const dir = path.join(homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles");
  if (!existsSync(dir)) return null;
  const moved = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".mobileprovision"))) {
    const r = await run("security", ["cms", "-D", "-i", path.join(dir, f)], { quiet: true });
    if (r.code !== 0) continue;
    const id = /<key>application-identifier<\/key>\s*<string>([^<]+)<\/string>/.exec(r.stdout)?.[1] ?? "";
    const exp = Date.parse(/<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/.exec(r.stdout)?.[1] ?? "");
    if (!/\.com\.weiheng\.padsync(\.|$)/.test(id) || !(exp - now < RENEW_BELOW_MS)) continue;
    const old = path.join(homedir(), ".padsync/old-profiles");
    mkdirSync(old, { recursive: true });
    renameSync(path.join(dir, f), path.join(old, f));
    moved.push(id.split(".").pop());
  }
  return moved.length ? { name: "renew signature", ok: true, detail: `set aside ${moved.length} expiring profile(s); Xcode fetches new ones` } : null;
}

async function xcodegenIfStale(dir) {
  const yml = path.join(dir, "project.yml");
  const proj = readdirSync(dir).find((f) => f.endsWith(".xcodeproj"));
  const pbx = proj && path.join(dir, proj, "project.pbxproj");
  if (pbx && existsSync(pbx) && statSync(pbx).mtimeMs >= statSync(yml).mtimeMs) return { name: "xcodegen", ok: "skipped", detail: "project is current" };
  const r = await run("xcodegen", [], { cwd: dir, timeout: 120_000 });
  return { name: "xcodegen", ok: r.code === 0, detail: r.code === 0 ? "regenerated" : cap(r.stderr || r.stdout, 400) };
}

/**
 * Builds, installs and launches on one device. Returns { ok, steps, needsUser, device, failure? }.
 * `beforeInstall` runs between the build and the install. Exported for ship.mjs.
 */
export async function installTo(want, { configuration = "Debug", build = true, launch = true, waitUnlock = 120, beforeInstall } = {}) {
  const steps = [];
  const needsUser = [];
  // A new worktree lacks the signing team, which git ignores: without it Xcode says "sign in".
  const home = await mainCheckout();
  const copied = copyLocalFiles(home, REPO);
  if (copied.length) steps.push({ name: "local settings", ok: true, detail: `copied ${copied.join(", ")} from ${home}` });
  const cfg = config();
  if (build && !cfg.team) {
    const fix = `No signing team: set DEVELOPMENT_TEAM in ${path.join(home, "ios/Config/Local.xcconfig")} (see Local.xcconfig.example). Worktrees copy it from there.`;
    return { ok: false, steps: [...steps, { name: "signing team", ok: false, detail: "ios/Config/Local.xcconfig is missing or names no team" }], needsUser: [fix], failure: { type: "SIGNING", retry: false, fix } };
  }
  const list = await devices();
  if (!list.ok) return { ok: false, steps: [{ name: "list devices", ok: false, detail: list.error }], needsUser: ["xcrun devicectl failed: is Xcode installed and opened once?"] };
  const defaults = readState("devices.json", {});
  const dev = pickDevice(list.devices, want, defaults);
  if (!dev) {
    const seen = list.devices.filter((d) => d.physical).map((d) => `${d.name} (${d.model}, ${d.connection})`).join("; ") || "none";
    return { ok: false, steps: [{ name: `find ${want}`, ok: false, detail: `no matching physical device; seen: ${seen}` }], needsUser: [`Connect the ${want} (USB the first time) and unlock it.`] };
  }
  const label = `${dev.model} "${dev.name}"`;
  steps.push({ name: "device", ok: true, detail: `${label} via ${dev.connection}, iOS ${dev.os}` });
  if (dev.developerMode && dev.developerMode !== "enabled") {
    const f = classifyFailure("Developer Mode disabled", label);
    return { ok: false, steps, needsUser: [f.fix], device: dev, failure: f };
  }

  const ios = path.join(REPO, "ios");
  const derived = path.join(ios, "build");
  const app = path.join(derived, `Build/Products/${configuration}-iphoneos/padSync.app`);
  if (build) {
    steps.push(await xcodegenIfStale(ios));
    const renewed = await setAsideExpiringProfiles();
    if (renewed) steps.push(renewed);
    const r = await run(path.join(REPO, "scripts/apple-build.sh"), [
      "-project", "PadSync.xcodeproj", "-scheme", "PadSync", "-configuration", configuration,
      "-destination", `id=${dev.udid}`, "-derivedDataPath", derived, "-allowProvisioningUpdates", "build",
    ], { cwd: ios, timeout: 30 * 60_000 });
    if (r.code !== 0) {
      const f = classifyFailure(`${r.stdout}\n${r.stderr}`, label);
      steps.push({ name: `build ${configuration}`, ok: false, detail: f.type + (f.errors ? `: ${f.errors.join(" | ")}` : "") });
      return { ok: false, steps, needsUser: [f.fix], device: dev, failure: f };
    }
    steps.push({ name: `build ${configuration}`, ok: true, detail: `${Math.round(r.ms / 1000)} s` });
  }
  if (!existsSync(app)) return { ok: false, steps: [...steps, { name: "find app", ok: false, detail: `${app} missing; build first` }], needsUser: [], device: dev };

  await beforeInstall?.();

  // Install (and launch), retrying while the device is locked or briefly unreachable.
  const attempt = async (name, args, seconds = waitUnlock) => {
    const deadline = Date.now() + seconds * 1000;
    let told = false;
    for (;;) {
      const r = await run("xcrun", ["devicectl", "device", ...args], { timeout: 10 * 60_000 });
      if (r.code === 0) return { ok: true, r };
      const f = classifyFailure(`${r.stdout}\n${r.stderr}`, label);
      if (f.retry && Date.now() < deadline) {
        if (!told) console.log(`… ${name}: ${f.type}; ${f.fix}`);
        told = true;
        await wait(10_000);
        continue;
      }
      return { ok: false, f };
    }
  };
  const inst = await attempt("install", ["install", "app", "--device", dev.identifier, app]);
  if (!inst.ok) {
    steps.push({ name: "install", ok: false, detail: inst.f.type });
    return { ok: false, steps, needsUser: [inst.f.fix], device: dev, failure: inst.f };
  }
  steps.push({ name: "install", ok: true });

  const sha = (await git(["rev-parse", "--short", "HEAD"])).out;
  const dirty = (await git(["status", "--porcelain", "--", "ios"])).out !== "";
  const prof = await profileOf(app);
  const installs = readState("installs.json", {});
  installs[dev.udid] = { name: dev.name, model: dev.model, kind: dev.kind, at: new Date().toISOString(), sha: sha + (dirty ? "+dirty" : ""), configuration, ...prof };
  writeState("installs.json", installs);
  if (prof?.expires) {
    const soon = Date.parse(prof.expires) - Date.now() < RENEW_BELOW_MS;
    steps.push({ name: "signature", ok: !soon, detail: `expires ${prof.expires}${soon ? " (soon: Xcode didn't renew it)" : ""}` });
    if (soon) needsUser.push(`The app on ${label} is signed until ${prof.expires} only: open ios/PadSync.xcodeproj in Xcode once (Signing & Capabilities) so it renews, then ship again.`);
  }

  if (launch) {
    const l = await attempt("launch", ["process", "launch", "--device", dev.identifier, cfg.iosBundleId], Math.min(waitUnlock, 20));
    if (!l.ok) {
      // The new version is installed and opens when tapped. Only an untrusted developer, which shows
      // up first at launch, keeps it from running.
      const installed = l.f.type === "LOCKED" || l.f.type === "DEVICE_UNAVAILABLE";
      steps.push({ name: "launch", ok: installed ? "skipped" : false, detail: installed ? `${l.f.type}: installed, not opened` : l.f.type });
      if (installed) return { ok: true, steps, needsUser, device: dev };
      return { ok: false, steps, needsUser: [l.f.fix], device: dev, failure: l.f };
    }
    steps.push({ name: "launch", ok: true });
  }
  return { ok: true, steps, needsUser, device: dev };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs();
  if (a.list) {
    const l = await devices();
    emit({ ok: l.ok, devices: l.devices.filter((d) => d.physical || a.all), installs: readState("installs.json", {}) });
  } else if (a["set-default"]) {
    // --set-default ipad "iPad Pro 13-inch (M4)": which model "ipad"/"iphone" means when several are connected.
    const d = readState("devices.json", {});
    d[a["set-default"]] = a._[0];
    writeState("devices.json", d);
    emit({ ok: true, defaults: d });
  } else {
    if (!a.device) {
      console.error("usage: install.mjs --device ipad|iphone|<name>|<udid> [--config Debug|Release] [--no-build] [--no-launch] [--wait-unlock 120]");
      process.exit(2);
    }
    const r = await installTo(a.device, { configuration: a.config ?? "Debug", build: !a["no-build"], launch: !a["no-launch"], waitUnlock: Number(a["wait-unlock"] ?? 120) });
    emit({ ...r, failure: r.failure ? { type: r.failure.type, errors: r.failure.errors } : undefined });
  }
}

