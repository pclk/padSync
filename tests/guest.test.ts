import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Guest mode (src/lib/guest.ts): signed-in screens answered in this browser, nothing synced.

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
});
afterEach(() => vi.unstubAllGlobals());

describe("guest mode", () => {
  it("is on only when asked", async () => {
    const { isGuest } = await import("@/lib/guest");
    expect(isGuest()).toBe(false);
    store.set("padsync.guest", "1");
    expect(isGuest()).toBe(true);
  });

  it("turns on from ?guest=1 and off from ?guest=0", async () => {
    vi.stubGlobal("location", { search: "?guest=1" });
    expect((await import("@/lib/guest")).isGuest()).toBe(true);
    vi.resetModules();
    vi.stubGlobal("location", { search: "?guest=0" });
    expect((await import("@/lib/guest")).isGuest()).toBe(false);
  });

  it("answers as a signed-in guest, keeps preferences locally, and refuses what needs an account", async () => {
    const { guestAnswer, GUEST_REFUSAL } = await import("@/lib/guest");
    expect((await guestAnswer("GET", "/api/status", null)).body).toMatchObject({ authed: true, guest: true, login: "guest" });
    const model = { agent: "codex", options: { model: "gpt-6.2-sol" } };
    await guestAnswer("PUT", "/api/prefs", { key: "ai.pipeline", value: model });
    expect((await guestAnswer("GET", "/api/prefs", null)).body).toEqual({ prefs: { "ai.pipeline": model }, updatedAt: {} });
    await guestAnswer("PUT", "/api/prefs", { key: "ai.pipeline", value: null });
    expect((await guestAnswer("GET", "/api/prefs", null)).body).toEqual({ prefs: {}, updatedAt: {} });
    expect((await guestAnswer("GET", "/api/chat/threads", null)).body).toEqual({ threads: [], bridgeSeenAt: null });
    for (const [m, p] of [["POST", "/api/jobs"], ["POST", "/api/chat/threads"], ["POST", "/api/tokens"], ["GET", "/api/pdfs"]]) {
      expect(await guestAnswer(m, p, null)).toEqual({ status: 403, body: { error: GUEST_REFUSAL } });
    }
    expect((await guestAnswer("POST", "/api/sync", null)).status).toBe(401);
  });

  it("answers only this page's own /api/ requests; everything else goes out", async () => {
    store.set("padsync.guest", "1");
    const real = vi.fn(async () => new Response("real"));
    vi.stubGlobal("location", { search: "", href: "https://p.siew.dev/settings", origin: "https://p.siew.dev" });
    vi.stubGlobal("window", { fetch: real });
    const { installGuestApi } = await import("@/lib/guest");
    installGuestApi();
    const f = (globalThis as unknown as { window: { fetch: typeof fetch } }).window.fetch;
    expect(await (await f("/api/status")).json()).toMatchObject({ guest: true });
    expect(real).not.toHaveBeenCalled();
    await f("https://lectern.example/api/speak?text=hi");
    await f("/notebook?id=1");
    expect(real).toHaveBeenCalledTimes(2);
  });
});
