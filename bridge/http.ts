// The bridge's requests, over connections that can be replaced. Node 26's fetch puts every request to
// a server on one HTTP/2 connection and keeps that connection after it has broken: when the network
// drops out for a minute, each later request fails at once ("fetch failed", ERR_HTTP2_INVALID_SESSION)
// until the bridge restarts, with a course run frozen halfway. Over HTTP/1.1 a broken connection is
// thrown away and the next request opens another. Erasable TypeScript only (see lib.ts).

/** Node keeps the Agent behind fetch here; older versions, which never used HTTP/2 by default, don't. */
const AGENT = Symbol.for("undici.globalDispatcher.2");

type Agent = { constructor: new (o: { allowH2: boolean }) => Agent };

/** Makes every fetch in this process use HTTP/1.1. False: nothing to change, or not possible here. */
export async function keepToHttp1(): Promise<boolean> {
  // Node makes the Agent with the first fetch; this one reads no network.
  await fetch("data:,");
  const slots = globalThis as unknown as Record<symbol, Agent | undefined>;
  const now = slots[AGENT];
  if (!now) return false;
  try {
    slots[AGENT] = new now.constructor({ allowH2: false });
    return slots[AGENT] !== now;
  } catch {
    return false;
  }
}
