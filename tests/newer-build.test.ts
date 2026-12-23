import { afterEach, describe, expect, it, vi } from "vitest";
import { newerBuild, requireNewestBuild, UPDATE_WANTED } from "../src/lib/newer-build";
import { OUTDATED_APP, outdatedApp } from "../bridge/pictures";
import { pipelineRequest } from "../src/lib/pipeline";
import type { FolderEntity } from "../src/lib/types";

// A course run started by a page still on the previous build comes out without what the new one shows.

class Worker_ extends EventTarget { state = "installing"; become(s: string) { this.state = s; this.dispatchEvent(new Event("statechange")); } }
type Reg = { waiting: Worker_ | null; installing: Worker_ | null; update: () => Promise<void> };
const page = (reg: Reg | undefined, controller: object | null = {}) =>
  vi.stubGlobal("navigator", { serviceWorker: { controller, getRegistration: async () => reg } });

afterEach(() => vi.unstubAllGlobals());

describe("a page on an older build", () => {
  it("is found whether the new build is waiting, still arriving, or not yet known", async () => {
    page({ waiting: new Worker_(), installing: null, update: async () => {} });
    expect(await newerBuild()).toBe(true);
    const reg: Reg = { waiting: null, installing: null, update: async () => {
      const w = reg.installing = new Worker_();
      setTimeout(() => { reg.waiting = w; reg.installing = null; w.become("installed"); }, 5);
    } };
    page(reg);
    expect(await newerBuild()).toBe(true);
  });

  it("isn't mistaken for the newest build, a first visit or a device without a network", async () => {
    page({ waiting: null, installing: null, update: async () => {} });
    expect(await newerBuild()).toBe(false);
    page({ waiting: new Worker_(), installing: null, update: async () => {} }, null);
    expect(await newerBuild()).toBe(false);
    page({ waiting: null, installing: null, update: async () => { throw new Error("offline"); } });
    expect(await newerBuild()).toBe(false);
    page({ waiting: null, installing: null, update: () => new Promise(() => {}) });
    expect(await newerBuild(10)).toBe(false);
  });

  it("is asked to reload before a run, and the bar comes back", async () => {
    page({ waiting: new Worker_(), installing: null, update: async () => {} });
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const wanted = vi.fn();
    target.addEventListener(UPDATE_WANTED, wanted);
    await expect(requireNewestBuild()).rejects.toThrow(/Press Reload/);
    expect(wanted).toHaveBeenCalledOnce();
  });
});

it("the bridge makes no pages for an app that can't show their pictures", () => {
  const course = { id: "c", data: { course: { code: "T1", concepts: [], weeks: [] } } } as unknown as FolderEntity;
  for (const step of ["process", "pages"] as const) {
    expect(outdatedApp(pipelineRequest(course, [], step))).toBe(false);
    expect(outdatedApp({ step })).toBe(true);
  }
  expect(outdatedApp({ step: "concepts" })).toBe(false);
  expect(OUTDATED_APP).toMatch(/quit padSync and open it again/);
});
