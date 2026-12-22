// Real native dialogue, two synced stores, a private Worker and a scripted bridge.
// Only generated questions enter the audio tap. No microphone or AI account is used.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionToken } from "./devices.mjs";
import { freePort, startWorker } from "./native-harness.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const mac = path.join(root, "mac");
const build = path.join(mac, "build");
const output = path.join(build, "dialogue-benchmark.json");
const log = path.join(build, "dialogue-benchmark.log");
const questions = [
  ["Can you explain the definition of a limit?", "limit", "A limit describes what a function approaches."],
  ["What is the capital of France?", "france", "The capital of France is Paris."],
  ["How do I find the area of a circle?", "circle", "Multiply pi by the radius squared."],
  ["What is the purpose of a control group?", "control", "It gives us a baseline for comparison."],
  ["Why do plants need sunlight?", "sunlight", "Plants use light to make sugar."],
  ["How does gravity affect the moon?", "moon", "Gravity keeps the moon in orbit."],
];
const rounds = Number(process.env.DIALOGUE_ROUNDS ?? 1);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) throw new Error("DIALOGUE_ROUNDS must be 1–20");
const temp = mkdtempSync(path.join(os.tmpdir(), "padsync-dialogue-"));
let worker;
try {
  mkdirSync(build, { recursive: true });
  if (!existsSync(path.join(root, "out/index.html"))) execFileSync("npm", ["run", "build"], { cwd: root });
  execFileSync("xcodegen", ["generate"], { cwd: mac });
  const fixtures = questions.map(([question, keyword, answer], i) => {
    const file = i + ".wav";
    execFileSync("say", ["-v", "Samantha", "-o", path.join(temp, file), "--data-format=LEI16@48000", question]);
    return { file, question, keyword, answer };
  });
  writeFileSync(path.join(temp, "fixtures.json"), JSON.stringify(Array(rounds).fill(fixtures).flat()));
  worker = await startWorker({ port: await freePort(), stateDir: path.join(temp, "state") });
  console.log("Running " + fixtures.length * rounds + " dialogue turns with muted playback…");
  const fd = openSync(log, "w");
  try {
    execFileSync(path.join(root, "scripts/apple-build.sh"), ["-scheme", "PadSyncMac", "-destination", "platform=macOS", "-derivedDataPath", "build",
      "-parallel-testing-enabled", "NO", "-only-testing:PadSyncMacTests/DialogueBenchmarkTests", "test"], {
      cwd: mac, stdio: ["ignore", fd, fd],
      env: { ...process.env, TEST_RUNNER_PADSYNC_DIALOGUE_BENCH: temp,
        TEST_RUNNER_PADSYNC_TEST_BASE_URL: "http://localhost:" + worker.port,
        TEST_RUNNER_PADSYNC_TEST_SESSION: sessionToken() },
    });
  } catch {
    throw new Error("Dialogue benchmark failed. See " + log);
  } finally { closeSync(fd); }
  const timings = JSON.parse(readFileSync(path.join(temp, "timings.json"), "utf8"));
  if (timings.turns.length !== fixtures.length * rounds) throw new Error("Incomplete benchmark");
  const warm = timings.turns.slice(1);
  const words = text => text.toLowerCase().match(/[a-z]+/g)?.join(" ");
  const exact = timings.turns.filter(row => words(row.question) === words(row.transcript)).length;
  const summary = {};
  for (const key of Object.keys(warm[0]).filter(k => k.endsWith("Ms"))) {
    const values = warm.map(row => row[key]).sort((a, b) => a - b);
    if (!values.every(n => Number.isFinite(n) && n >= 0)) throw new Error("Invalid timing for " + key);
    const half = Math.floor(values.length / 2);
    summary[key] = {
      first: Math.round(timings.turns[0][key]),
      median: Math.round((values[half] + values[Math.floor((values.length - 1) / 2)]) / 2),
      max: Math.round(values.at(-1)),
    };
  }
  const report = { at: new Date().toISOString(), cpu: os.cpus()[0].model,
    input: "Samantha, 48 kHz mono, real-time replay", stt: "Parakeet TDT v3", tts: "Kokoro",
    reply: "Scripted bridge on a local Worker, no AI inference", playback: "Muted AVAudioPlayer clock",
    normalizedExactMatches: exact, warmTurns: warm.length, summary, ...timings };
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(exact + "/" + timings.turns.length + " transcripts matched after ignoring case and punctuation.");
  console.log("Milliseconds. Median and max exclude the first turn.");
  console.table(summary);
  console.log(output);
} finally {
  await worker?.stop();
  rmSync(temp, { recursive: true, force: true });
}
