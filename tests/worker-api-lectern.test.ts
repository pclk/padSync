import { beforeEach, describe, expect, it } from "vitest";
import { tokenHash, verifyTicket } from "../bridge/lectern.ts";
import { testRoom, type TestRoom } from "./helpers/room";
import { bridgeToken, call } from "./helpers/room-api";

// Lectern in the Worker: the bridge reports its tunnel's address; the Lecture tab gets it with a ticket signed by
// the reporting bridge's token hash, which the bridge's library server checks (tests/lectern-bridge.test.ts).

describe("worker: /api/bridge/lectern and /api/lectern", () => {
  let t: TestRoom;
  beforeEach(() => {
    t = testRoom();
  });

  it("gives the Lecture tab the bridge's address and a ticket only that bridge can check", async () => {
    expect((await call(t, "GET", "/api/lectern")).body).toEqual({ url: null });
    const mac = await bridgeToken(t);
    expect((await call(t, "POST", "/api/bridge/lectern", { url: "https://a-b.trycloudflare.com" }, { bearer: mac.token })).status).toBe(200);
    const { body } = await call(t, "GET", "/api/lectern");
    expect(body).toMatchObject({ url: "https://a-b.trycloudflare.com", ticket: expect.any(String), device: "Mac" });
    expect(verifyTicket(body.ticket, tokenHash(mac.token))).toBe(true);
    expect(verifyTicket(body.ticket, tokenHash("psd_someone_else"))).toBe(false);
  });

  it("forgets the address when the bridge says so, goes quiet, or its token is revoked", async () => {
    const mac = await bridgeToken(t);
    const report = (url: string | null) => call(t, "POST", "/api/bridge/lectern", { url }, { bearer: mac.token });
    await report("https://x.trycloudflare.com");
    await report(null);
    expect((await call(t, "GET", "/api/lectern")).body).toEqual({ url: null });

    await report("https://x.trycloudflare.com");
    t.setNow(Date.now() + 31 * 60_000);
    expect((await call(t, "GET", "/api/lectern")).body).toEqual({ url: null });
    t.setNow(Date.now());

    await report("https://x.trycloudflare.com");
    await call(t, "DELETE", `/api/tokens/${mac.id}`);
    expect((await call(t, "GET", "/api/lectern")).body).toEqual({ url: null });
  });

  it("takes only https addresses, only from a bridge, and gives tickets only to a session", async () => {
    const mac = await bridgeToken(t);
    expect((await call(t, "POST", "/api/bridge/lectern", { url: "http://192.168.1.2:4749" }, { bearer: mac.token })).status).toBe(400);
    expect((await call(t, "POST", "/api/bridge/lectern", { url: "https://x.trycloudflare.com" })).status).toBe(401);
    expect((await call(t, "GET", "/api/lectern", undefined, { bearer: mac.token })).status).toBeGreaterThanOrEqual(401);
  });
});
