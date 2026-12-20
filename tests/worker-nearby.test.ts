import { expect, it } from "vitest";
import { nearbyRole, notifyNearby } from "../worker/src/nearby";
import { testRoom } from "./helpers/room";

it("only enables nearby pairing on the device socket", () => {
  const request = (path: string, role: string) => new Request("https://example.org" + path, { headers: { "X-PadSync-Nearby": role } });
  expect(nearbyRole(request("/ws", "ipad"))).toBe("nearby-ipad");
  expect(nearbyRole(request("/ws", "mac"))).toBe("nearby-mac");
  expect(nearbyRole(request("/ws", "phone"))).toBeUndefined();
  expect(nearbyRole(request("/bridge", "mac"))).toBeUndefined();
});

it("rotates the ephemeral key on pairing, keeps browsers on the relay and rejects injected offers", () => {
  const room = testRoom();
  const [ipad, mac, web, bridge] = [room.connect(), room.connect(), room.connect(), room.connect("bridge")];
  notifyNearby([ipad], [mac], 2, true);
  expect(ipad.frames).toEqual(mac.frames);
  const first = ipad.frames[0] as {key: string};
  expect(atob(first.key)).toHaveLength(32);
  expect(first).toMatchObject({ t: "nearby", relay: false });
  notifyNearby([ipad], [mac], 3, false);
  expect(ipad.frames.at(-1)).toEqual({ t: "nearby", relay: true });
  room.message(web, JSON.stringify(first));
  room.message(bridge, JSON.stringify(first));
  expect(ipad.frames).toHaveLength(2);
  expect(web.frames).toHaveLength(0);
  expect(bridge.frames).toHaveLength(0);
  notifyNearby([ipad], [], 1, true);
  expect(ipad.frames.at(-1)).toMatchObject({ reset: true });
  notifyNearby([ipad], [mac], 2, true);
  expect(ipad.frames.at(-1)).not.toEqual(first);
});
