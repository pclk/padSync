import type { NextRequest } from "next/server";
import { LIVE_PASS_HEADER, allowedLogin, createBridgeTicket, createLivePass, livePassDevice } from "@/server/auth";
import { requireDevice } from "@/server/guard";
import { sealLive } from "@/server/live";
import { syncWorkerUrl } from "@/server/sync-worker";

// How the bridge hears of a new job at once instead of at its next poll: with the sync Worker set up,
// a ticket for its socket to the sync room (bridge/room.ts), which wakes it whenever a job is queued
// (src/server/sync-worker.ts wakeBridge); otherwise a Neon Realtime live query on queued jobs.
// Requests come with a live pass (from the last claim) and skip the database, so an idle bridge
// lets Neon scale to zero; without one, the device token is checked as usual.
export async function POST(req: NextRequest) {
  let device = livePassDevice(req.headers.get(LIVE_PASS_HEADER));
  if (!device) {
    const auth = await requireDevice(req);
    if (auth instanceof Response) return auth;
    device = auth.device.id;
  }
  const base = syncWorkerUrl();
  if (base) {
    const room = { url: `${base.replace(/^http/, "ws")}/bridge`, ticket: createBridgeTicket(allowedLogin()) };
    return Response.json({ enabled: false, room, livePass: createLivePass(device) }, { headers: { "cache-control": "no-store" } });
  }
  try {
    const live = await sealLive("select id from jobs where status = 'queued'");
    return Response.json({ ...live, livePass: createLivePass(device) }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "Realtime unavailable; polling continues." }, { status: 503 });
  }
}
