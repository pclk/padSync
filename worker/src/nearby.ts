// Only an authenticated /ws upgrade can opt in. Keep pairing material out of rows,
// socket attachments, ordinary browser sessions and bridge sockets.
export const PAD = "nearby-ipad", MAC = "nearby-mac";

export function nearbyRole(req: Request) {
  if (new URL(req.url).pathname !== "/ws") return;
  const role = req.headers.get("X-PadSync-Nearby");
  return role === "ipad" ? PAD : role === "mac" ? MAC : undefined;
}

type Peer = { send(text: string): void };

/** Called on membership changes, never for a pen sample. Only pair an unambiguous
 * Mac and iPad. An extra browser still needs the normal, lower-rate relay. */
export function notifyNearby(pads: Peer[], macs: Peer[], devices: number, pairChanged: boolean) {
  if (!pads.length && !macs.length) return;
  const paired = pads.length === 1 && macs.length === 1;
  const frame = JSON.stringify({
    t: "nearby", relay: !paired || devices > 2,
    ...(pairChanged && (paired
      ? { name: crypto.randomUUID(), key: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))) }
      : { reset: true })),
  });
  for (const peer of [...pads, ...macs]) {
    try { peer.send(frame); } catch { /* close or reconnect will refresh membership */ }
  }
}
