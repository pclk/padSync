import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Toolbar, prompt, gesture and lasso settings live in localStorage, which a new deployment's
// address can leave empty; a per-kind-of-device server copy brings them back.

vi.mock("@/lib/chat-api", () => ({ getPrefs: vi.fn(), putPref: vi.fn(async () => ({})) }));

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("merging the server copy", () => {
  it("restores every setting into a wiped browser", async () => {
    const { mergeBackup } = await import("@/lib/device-settings");
    const store = memory();
    const remote = { "padsync.rail": { v: '{"style":"circle"}', at: 100 }, "padsync.prompts": { v: "[]", at: 90 } };
    expect(mergeBackup(store, remote)).toEqual({ changed: true, newer: false });
    expect(store.getItem("padsync.rail")).toBe('{"style":"circle"}');
    expect(store.getItem("padsync.prompts")).toBe("[]");
  });

  it("lets a default a screen saved by itself lose to the copy", async () => {
    const { mergeBackup, noteSettingWrite } = await import("@/lib/device-settings");
    const store = memory();
    vi.stubGlobal("localStorage", store);
    // The editor mounts first and saves its default into the empty browser.
    store.setItem("padsync.rail", '{"style":"bar"}');
    noteSettingWrite("padsync.rail", null, '{"style":"bar"}', true);
    expect(mergeBackup(store, { "padsync.rail": { v: '{"style":"circle"}', at: 100 } }).changed).toBe(true);
    expect(store.getItem("padsync.rail")).toBe('{"style":"circle"}');
  });

  it("keeps a setting changed here since the copy, and asks to send it", async () => {
    const { mergeBackup, noteSettingWrite } = await import("@/lib/device-settings");
    const store = memory();
    vi.stubGlobal("localStorage", store);
    store.setItem("padsync.prompts", "[1]");
    noteSettingWrite("padsync.prompts", "[0]", "[1]");
    // A setting changed only here and one changed only there both survive.
    const r = mergeBackup(store, { "padsync.prompts": { v: "[0]", at: 1 }, "padsync.lasso": { v: "{}", at: 1 } });
    expect(r).toEqual({ changed: true, newer: true });
    expect(store.getItem("padsync.prompts")).toBe("[1]");
    expect(store.getItem("padsync.lasso")).toBe("{}");
  });

  it("ignores writes that aren't device settings or don't change anything", async () => {
    const { noteSettingWrite, snapshotSettings } = await import("@/lib/device-settings");
    const store = memory();
    vi.stubGlobal("localStorage", store);
    noteSettingWrite("padsync.lastSyncedAt", "1", "2");
    noteSettingWrite("padsync.rail", "{}", "{}");
    expect(store.getItem("padsync.deviceSettingsAt")).toBe(null);
    store.setItem("padsync.rail", "{}");
    expect(snapshotSettings(store)).toEqual({ "padsync.rail": { v: "{}", at: 0 } });
  });
});

describe("starting up", () => {
  it("restores a wiped browser on load and tells the screens", async () => {
    const api = await import("@/lib/chat-api");
    const store = memory();
    vi.stubGlobal("localStorage", store);
    vi.stubGlobal("document", { addEventListener() {}, visibilityState: "visible" });
    vi.mocked(api.getPrefs).mockResolvedValue({ prefs: { "device.ipad": { "padsync.rail": { v: '{"dock":"right"}', at: 5 } } }, updatedAt: {} });
    const { startDeviceSettings, subscribeSettings } = await import("@/lib/device-settings");
    const told = vi.fn();
    subscribeSettings(told);
    await startDeviceSettings("ipad");
    expect(store.getItem("padsync.rail")).toBe('{"dock":"right"}');
    expect(told).toHaveBeenCalled();
  });

  it("keeps the iPad's and the Mac's copies apart, and refuses unknown keys", async () => {
    const { workerApi } = await import("./helpers/worker-api");
    const api = await workerApi();
    const put = (key: string, value: unknown) => api.call("PUT", "/api/prefs", { key, value });
    expect((await put("device.ipad", { "padsync.rail": { v: "{}", at: 1 } })).status).toBe(200);
    expect((await put("device.desktop", { "padsync.rail": { v: "{}", at: 1 } })).status).toBe(200);
    // The iPhone's copy (plan D7) is merged per setting by time, like the others.
    expect((await put("device.phone", { "padsync.cards.newPerDay": { v: "30", at: 5 }, "padsync.cards.retention": { v: "0.85", at: 5 } })).status).toBe(200);
    expect((await put("device.phone", { "padsync.cards.newPerDay": { v: "10", at: 3 } })).status).toBe(200);
    expect((await put("device.ipad", { "padsync.secret": { v: "x", at: 1 } })).status).toBe(400);
    const prefs = (await api.call("GET", "/api/prefs")).body.prefs;
    expect(prefs["device.ipad"]).toEqual({ "padsync.rail": { v: "{}", at: 1 } });
    expect(prefs["device.phone"]).toEqual({ "padsync.cards.newPerDay": { v: "30", at: 5 }, "padsync.cards.retention": { v: "0.85", at: 5 } });
  });
});

describe("when the server can't be reached (PS-023)", () => {
  function page() {
    const store = memory();
    const win = new EventTarget(), doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("localStorage", store);
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    return { store, win, doc };
  }

  it("compares again once back online, then backs up edits without a reload", async () => {
    vi.useFakeTimers();
    try {
      const api = await import("@/lib/chat-api");
      const { store, win } = page();
      vi.mocked(api.getPrefs).mockReset().mockRejectedValueOnce(new Error("offline"));
      vi.mocked(api.putPref).mockReset().mockResolvedValue({ prefs: {}, updatedAt: {} });
      const { startDeviceSettings, noteSettingWrite, subscribeSettings } = await import("@/lib/device-settings");
      await startDeviceSettings("ipad");
      store.setItem("padsync.rail", '{"dock":"left"}');
      noteSettingWrite("padsync.rail", null, '{"dock":"left"}');
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.putPref).not.toHaveBeenCalled(); // nothing goes over a copy not yet seen

      vi.mocked(api.getPrefs).mockResolvedValue({ prefs: { "device.ipad": { "padsync.lasso": { v: '{"x":1}', at: 5 } } }, updatedAt: {} });
      const told = vi.fn();
      subscribeSettings(told);
      win.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getItem("padsync.lasso")).toBe('{"x":1}');
      expect(told).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      expect(api.putPref).toHaveBeenCalledWith("device.ipad", expect.objectContaining({ "padsync.rail": expect.objectContaining({ v: '{"dock":"left"}' }) }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed backup when the page is online again", async () => {
    vi.useFakeTimers();
    try {
      const api = await import("@/lib/chat-api");
      const { store, win } = page();
      vi.mocked(api.getPrefs).mockReset().mockResolvedValue({ prefs: {}, updatedAt: {} });
      vi.mocked(api.putPref).mockReset().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ prefs: {}, updatedAt: {} });
      const { startDeviceSettings, noteSettingWrite } = await import("@/lib/device-settings");
      await startDeviceSettings("desktop");
      store.setItem("padsync.prompts", "[1]");
      noteSettingWrite("padsync.prompts", null, "[1]");
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.putPref).toHaveBeenCalledTimes(1);
      win.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(10);
      expect(api.putPref).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one fetch between callers starting at once", async () => {
    const api = await import("@/lib/chat-api");
    page();
    vi.mocked(api.getPrefs).mockReset().mockResolvedValue({ prefs: {}, updatedAt: {} });
    const { startDeviceSettings } = await import("@/lib/device-settings");
    await Promise.all([startDeviceSettings("ipad"), startDeviceSettings("ipad")]);
    expect(api.getPrefs).toHaveBeenCalledTimes(1);
  });
});

describe("two devices of one kind changing different settings (PS-043)", () => {
  const entries = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, at]) => [k, { v: `${k}@${at}`, at }]));
  for (const order of ["A then B", "B then A"]) {
    for (const shape of ["full copies", "patches"]) {
      it(`keeps both changes, ${order}, sending ${shape}`, async () => {
        const { workerApi } = await import("./helpers/worker-api");
        const api = await workerApi();
        const put = (value: unknown) => api.call("PUT", "/api/prefs", { key: "device.ipad", value });
        await put(entries({ "padsync.rail": 100, "padsync.tool": 100 }));
        const a = shape === "full copies" ? entries({ "padsync.rail": 200, "padsync.tool": 100 }) : entries({ "padsync.rail": 200 });
        const b = shape === "full copies" ? entries({ "padsync.rail": 100, "padsync.tool": 150 }) : entries({ "padsync.tool": 150 });
        for (const v of order === "A then B" ? [a, b] : [b, a]) expect((await put(v)).status).toBe(200);
        const prefs = (await api.call("GET", "/api/prefs")).body.prefs;
        expect(prefs["device.ipad"]).toEqual(entries({ "padsync.rail": 200, "padsync.tool": 150 }));
      });
    }
  }

  it("still clears the whole copy on null", async () => {
    const { workerApi } = await import("./helpers/worker-api");
    const api = await workerApi();
    await api.call("PUT", "/api/prefs", { key: "device.ipad", value: entries({ "padsync.rail": 1 }) });
    expect((await api.call("PUT", "/api/prefs", { key: "device.ipad", value: null })).status).toBe(200);
    expect((await api.call("GET", "/api/prefs")).body.prefs["device.ipad"]).toBeUndefined();
  });
});
