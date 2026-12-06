import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const NEW = "padsync-build-new";

/** CacheStorage with named caches, each recording what it was asked to put and fetch. */
function storage(initial: Record<string, Record<string, Response>> = {}) {
  const stores = new Map(Object.entries(initial).map(([name, files]) => [name, new Map(Object.entries(files))]));
  const caches = new Map<string, { put: ReturnType<typeof vi.fn>; addAll: ReturnType<typeof vi.fn>; match: ReturnType<typeof vi.fn> }>();
  let failAddAll = false;
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const files = stores.get(name)!;
    if (!caches.has(name)) {
      caches.set(name, {
        put: vi.fn(async (url: string, res: Response) => void files.set(url, res)),
        addAll: vi.fn(async (reqs: { url: string }[]) => {
          if (failAddAll) throw new Error("network");
          for (const r of reqs) files.set(r.url, new Response(`fetched ${r.url}`));
        }),
        match: vi.fn(async (url: string) => files.get(url)),
      });
    }
    return caches.get(name)!;
  };
  const api = {
    open,
    keys: async () => [...stores.keys()],
    delete: vi.fn(async (name: string) => stores.delete(name)),
    match: async () => undefined,
  };
  return { api, stores, caches, failNetwork: () => { failAddAll = true; } };
}

function worker(cs = storage(), assets = ["/_next/static/chunks/library.js"]) {
  const handlers: Record<string, (event: unknown) => void> = {};
  const fetch = vi.fn(async () => new Response("missing", { status: 404 }));
  const claim = vi.fn(async () => undefined);
  runInNewContext(readFileSync("public/sw.js", "utf8"), {
    importScripts: vi.fn(),
    Request: class { constructor(readonly url: string, readonly init?: RequestInit) {} },
    self: { padSyncBuild: { cache: NEW, assets }, location: { origin: "https://app.test" }, clients: { claim }, addEventListener: (name: string, fn: (event: unknown) => void) => { handlers[name] = fn; } },
    URL, fetch, caches: cs.api,
  });
  const install = async () => {
    let installed: Promise<void> | undefined;
    handlers.install({ waitUntil: (p: Promise<void>) => { installed = p; } });
    await installed;
  };
  const activate = async () => {
    let activated: Promise<void> | undefined;
    handlers.activate({ waitUntil: (p: Promise<void>) => { activated = p; } });
    await activated;
  };
  return { handlers, cs, install, activate, claim, fetch };
}

it("does not intercept API root or Next flight requests", () => {
  const { handlers } = worker();
  for (const path of ["/api", "/notebook?_rsc=123"]) {
    const respondWith = vi.fn();
    handlers.fetch({ request: { method: "GET", url: `https://app.test${path}`, mode: "cors" }, respondWith });
    expect(respondWith).not.toHaveBeenCalled();
  }
});

it("does not cache missing build assets", async () => {
  const { handlers, cs } = worker();
  let response: Promise<Response> | undefined;
  handlers.fetch({ request: { method: "GET", url: "https://app.test/_next/static/old.js" }, respondWith: (r: Promise<Response>) => { response = r; } });
  await response;
  expect(cs.caches.get(NEW)?.put ?? vi.fn()).not.toHaveBeenCalled();
});

it("installs the lazy library chunk together with the notebook shell", async () => {
  const { install, cs } = worker();
  await install();
  expect(cs.caches.get(NEW)!.addAll.mock.calls[0][0].map((r: Request) => r.url)).toEqual(expect.arrayContaining(["/", "/notebook", "/_next/static/chunks/library.js"]));
});

it("opens a saved notebook from its build's cached shell", async () => {
  const { handlers, cs } = worker(storage({ [NEW]: { "/notebook": new Response("notebook") } }));
  let response: Promise<Response> | undefined;
  handlers.fetch({ request: { method: "GET", url: "https://app.test/notebook?id=saved", mode: "navigate" }, respondWith: (r: Promise<Response>) => { response = r; } });
  expect(await (await response)?.text()).toBe("notebook");
  expect(cs.caches.get(NEW)!.match).toHaveBeenCalledWith("/notebook", { ignoreVary: true });
});

// PS-010: an update downloads only what changed.
const unchanged = Array.from({ length: 8 }, (_, i) => `/_next/static/chunks/same-${i}.js`);
const previousBuild = () => storage({
  "padsync-build-old": {
    "/": new Response("old shell"),
    "/manifest.webmanifest": new Response("old manifest"),
    ...Object.fromEntries(unchanged.map((u) => [u, new Response(`old ${u}`)])),
    "/_next/static/chunks/broken.js": new Response("error", { status: 500 }),
  },
  "not-ours": { "/_next/static/chunks/changed.js": new Response("someone else's") },
});

it("copies unchanged hashed files from the previous build and fetches the rest fresh", async () => {
  const assets = [...unchanged, "/_next/static/chunks/changed.js", "/_next/static/chunks/broken.js"];
  const { install, cs } = worker(previousBuild(), assets);
  await install();
  const cache = cs.caches.get(NEW)!;
  expect(cache.put.mock.calls.map(([url]) => url)).toEqual(unchanged);
  const fetched = cache.addAll.mock.calls[0][0] as { url: string; init: RequestInit }[];
  expect(fetched.map((r) => r.url)).toEqual(["/", "/notebook", "/cards", "/sources", "/settings", "/pencil-test", "/pencil-lab", "/doc", "/manifest.webmanifest", "/icon.png", "/apple-icon.png", "/_next/static/chunks/changed.js", "/_next/static/chunks/broken.js"]);
  expect(fetched.every((r) => r.init?.cache === "reload")).toBe(true);
  expect(await cs.stores.get(NEW)!.get(unchanged[0])!.text()).toBe(`old ${unchanged[0]}`);
  // The previous build stays as it was until the new worker activates.
  expect(cs.stores.get("padsync-build-old")!.size).toBe(unchanged.length + 3);
});

it("leaves no half-filled cache and keeps the previous build when an update fails", async () => {
  const cs = previousBuild();
  cs.failNetwork();
  const { install } = worker(cs, [...unchanged, "/_next/static/chunks/changed.js"]);
  await expect(install()).rejects.toThrow("network");
  expect(cs.api.delete).toHaveBeenCalledWith(NEW);
  expect(cs.stores.has(NEW)).toBe(false);
  expect(cs.stores.get("padsync-build-old")!.size).toBe(unchanged.length + 3);
});

it("serves the notebook offline from the new build after activating, and retires the old one", async () => {
  const { install, activate, claim, handlers, cs } = worker(previousBuild(), unchanged);
  await install();
  await activate();
  expect(claim).toHaveBeenCalled();
  expect(cs.stores.has("padsync-build-old")).toBe(false);
  expect(cs.stores.has("not-ours")).toBe(true);
  let response: Promise<Response> | undefined;
  handlers.fetch({ request: { method: "GET", url: "https://app.test/notebook?id=n1", mode: "navigate" }, respondWith: (r: Promise<Response>) => { response = r; } });
  expect(await (await response)?.text()).toBe("fetched /notebook");
});
