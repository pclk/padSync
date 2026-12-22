// Exercise the native pairing and delivery path against verify's private Worker.
import path from "node:path";
import { spawnSync } from "node:child_process";
import { sessionToken } from "./devices.mjs";

const base = new URL(process.env.BASE);
if (base.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(base.hostname)) throw new Error("Requires a local Worker");
const { status, signal, error } = spawnSync(path.resolve(import.meta.dirname, "../apple-build.sh"), ["swift-test", "--package-path", "ios/Packages/PadData", "--filter", "NearbyLinkTests"], {
  env: { ...process.env, PADSYNC_NEARBY_BASE: base.origin, PADSYNC_NEARBY_SESSION: sessionToken() }, stdio: "inherit",
});
if (status !== 0) throw error ?? new Error(`Nearby checks failed (${signal ?? status})`);
