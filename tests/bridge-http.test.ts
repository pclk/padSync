import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// A network that drops out leaves Node 26's shared HTTP/2 connection broken but in use, and the
// bridge couldn't reach padSync again until it restarted (bridge/http.ts). In a process of its own:
// the fix is for the whole process, and the server's certificate is made for the test.
const script = `
import http2 from "node:http2"; import net from "node:net"; import { readFileSync } from "node:fs";
const { keepToHttp1 } = await import(process.argv[2]);
const changed = await keepToHttp1();
const server = http2.createSecureServer({ key: readFileSync("k.pem"), cert: readFileSync("c.pem"), allowHTTP1: true }, (req, res) => res.end(req.httpVersion));
await new Promise((r) => server.listen(0, r));
let lost = false;
const pipe = net.createServer((a) => {
  const b = net.connect(server.address().port, "localhost");
  const pass = (from, to) => { from.on("data", (d) => lost || to.write(d)); from.on("error", () => {}); from.on("close", () => to.destroy()); };
  pass(a, b); pass(b, a);
});
await new Promise((r) => pipe.listen(0, r));
const ask = async (ms) => { try { return await (await fetch("https://localhost:" + pipe.address().port, { signal: AbortSignal.timeout(ms) })).text(); } catch (e) { return e.message; } };
const before = await ask(5000);
lost = true;
await Promise.all([ask(200), ask(200), ask(200)]);
lost = false;
console.log(JSON.stringify({ changed, before, after: [await ask(5000), await ask(5000), await ask(5000)] }));
process.exit(0);
`;

it("reaches padSync again after the network drops out, without a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "padsync-http-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "1", "-subj", "/CN=localhost"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "drop.mjs"), script);
  const { stdout } = await promisify(execFile)(process.execPath, ["drop.mjs", resolve("bridge/http.ts")], { cwd: dir, env: { ...process.env, NODE_NO_WARNINGS: "1", NODE_TLS_REJECT_UNAUTHORIZED: "0" } });
  const r = JSON.parse(stdout) as { changed: boolean; before: string; after: string[] };
  expect(r.before).toBe("1.1");
  expect(r.after).toEqual(["1.1", "1.1", "1.1"]);
}, 20_000);
