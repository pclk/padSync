// Execute only the bundled player and its pinned WASM loader. The model's answer
// is worker data, never JS, a command, a host Python script or a filesystem path.
import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const self = {
  postMessage: ({ error, matches }) => parentPort.postMessage({ error, matches }),
};
const context = { self };
if (workerData.language === "python") {
  const root = new URL(import.meta.resolve("@micropython/micropython-webassembly-pyscript/micropython.mjs"));
  const wasm = await WebAssembly.compile(readFileSync(new URL("micropython.wasm", root)));
  // Only the numeric, clock, memory and virtual filesystem imports needed by
  // MicroPython. Disable the JS proxy at the WASM boundary even for indirect imports.
  function instantiateWasm(info, receive) {
    for (const group of Object.values(info)) for (const key of Object.keys(group)) {
      if (!/^(invoke_[iv]+|mp_js_(random_u32|ticks_ms|time_ms)|__syscall_\w+|fd_\w+|_abort_js|emscripten_resize_heap|_emscripten_throw_longjmp)$/.test(key))
        group[key] = () => { throw Error("Python JS interop is unavailable."); };
    }
    receive(new WebAssembly.Instance(wasm, info));
    return {};
  }
  Object.assign(context, { crypto: globalThis.crypto, instantiateWasm, TextDecoder, TextEncoder, WorkerGlobalScope: true, location: { href: "blob:offline" }, performance });
  self.location = context.location;
  const loader = readFileSync(root, "utf8")
    .replace("let Module={locateFile:", "let Module={instantiateWasm,locateFile:")
    .replace("export default _createMicroPythonModule;export async function load", "async function load")
    .replaceAll("import.meta.url", "self.location.href");
  if (!loader.includes("let Module={instantiateWasm,")) throw Error("Unsupported MicroPython loader.");
  await runInNewContext("(async()=>{" + loader + "})();", context);
}
runInNewContext(readFileSync(new URL("../src/code-practice/runner.js", import.meta.url), "utf8"), context);
await self.onmessage({ data: workerData });
