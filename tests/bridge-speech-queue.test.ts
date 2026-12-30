import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Speech } from "../bridge/speech";

// The speech worker takes one request at a time (bridge/speech.ts): your voice goes before the
// AI's, and a sentence voiced ahead (prepare) is used when the device asks for it. A fake worker
// stands in for `uv run … transcribe.py`: it answers each request after a delay and logs the order.

async function fakeWorker(delayMs: number) {
  const dir = await mkdtemp(join(tmpdir(), "padsync-speech-"));
  const log = join(dir, "log");
  const bin = join(dir, "uv");
  await writeFile(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const queue = [];
let busy = false;
const next = () => {
  if (busy || !queue.length) return;
  busy = true;
  const req = queue.shift();
  fs.appendFileSync(${JSON.stringify(log)}, (req.speak ? "speak:" + req.speak : "hear:" + req.path) + "\\n");
  setTimeout(() => {
    process.stdout.write(JSON.stringify(req.speak ? { id: req.id, audio: Buffer.from("wav:" + req.speak).toString("base64"), ms: ${delayMs} } : { id: req.id, text: "heard " + req.path, ms: ${delayMs} }) + "\\n");
    busy = false;
    next();
  }, ${delayMs});
};
process.stdout.write('{"ready": true}\\n');
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    queue.push(JSON.parse(buf.slice(0, nl)));
    buf = buf.slice(nl + 1);
    next();
  }
});
`,
  );
  await chmod(bin, 0o755);
  return {
    bin,
    order: async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("bridge: the speech worker's queue", () => {
  it.concurrent("hears your voice before sentences waiting to be spoken", async () => {
    const w = await fakeWorker(30);
    const speech = new Speech({ uvBin: w.bin });
    try {
      await speech.start();
      const said = [speech.speak("One."), speech.speak("Two."), speech.speak("Three.")];
      await new Promise((r) => setTimeout(r, 5));
      const heard = speech.transcribe("/tmp/voice.webm");
      const got = await heard;
      await Promise.all(said);
      expect(got).toMatchObject({ text: "heard /tmp/voice.webm", computeMs: 30 });
      // "One." was already with the worker; the voice message goes next, ahead of the rest.
      expect(await w.order()).toEqual(["speak:One.", "hear:/tmp/voice.webm", "speak:Two.", "speak:Three."]);
      expect(got.waitMs).toBeGreaterThanOrEqual(15);
    } finally {
      speech.stop();
      await w.cleanup();
    }
  });

  it.concurrent("uses a sentence voiced ahead instead of making it again", async () => {
    const w = await fakeWorker(40);
    const speech = new Speech({ uvBin: w.bin });
    try {
      await speech.start();
      speech.prepare("Why reflexive?");
      speech.prepare("Why reflexive?");
      await new Promise((r) => setTimeout(r, 20));
      const v = await speech.speak("Why reflexive?");
      expect(v?.wav.toString()).toBe("wav:Why reflexive?");
      expect(v).toMatchObject({ early: true, computeMs: 0 });
      expect(v!.waitMs).toBeLessThan(40);
      expect(await w.order()).toEqual(["speak:Why reflexive?"]);
    } finally {
      speech.stop();
      await w.cleanup();
    }
  });
});

describe("the speech packages", () => {
  // Three places start transcribe.py. The Mac app runs uv offline, so a list that differs from the
  // one the script prepared finds no packages, and an unpinned torch once broke the AI's voice.
  it("are pinned to the same versions everywhere, torch included", async () => {
    const pins = async (path: string, from: string) => {
      const line = (await readFile(join(__dirname, "..", path), "utf8")).split("\n").find((l) => l.includes(from));
      return line?.match(/[a-z][a-z-]*(?:\[en\])?==[\d.]+/g);
    };
    const bridge = await pins("bridge/speech.ts", "const PACKAGES");
    expect(bridge).toContainEqual(expect.stringMatching(/^torch==/));
    expect(await pins("mac/PadSyncMac/Chat/LocalSpeech.swift", "var packages")).toEqual(bridge);
    expect(await pins("scripts/prepare-mac-speech.sh", "packages=(")).toEqual(bridge);
  });
});
