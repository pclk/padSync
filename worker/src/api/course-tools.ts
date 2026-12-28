import { z } from "zod";
import { courseLevels, parseCourseCall, type CourseAccess, type CourseCall } from "../../../bridge/course-tools";
import { error, json, type Area, type RoomContext } from "./types";

// The signed-in desktop owns settings, review queues and publication. A tool call
// is a short rendezvous, never a job to replay after the caller has gone away.
// The jobs it starts have the normal durable job IDs, recovery and receipts.
type Answer = { result?: unknown; error?: string };
interface Pending {
  deviceId: string;
  target: string;
  call: CourseCall;
  claim?: string;
  finish(answer: Answer): void;
}
const inboxes = new WeakMap<RoomContext, Map<string, Pending>>();
function inbox(room: RoomContext) {
  let map = inboxes.get(room);
  if (!map) inboxes.set(room, map = new Map());
  return map;
}
export function waitingTools(room: RoomContext) {
  return Array.from(inbox(room), ([id, p]) => ({ id, target: p.target, claimed: !!p.claim })).filter(t => !t.claimed);
}
function access(room: RoomContext, id: string) {
  return room.sql.exec<{ course_access: CourseAccess }>(
    "select course_access from device_tokens where id=? and revoked_at is null", id).toArray()[0]?.course_access ?? "off";
}
function allowed(room: RoomContext, pending: Pending) {
  try {
    parseCourseCall(pending.call.name, pending.call.args, access(room, pending.deviceId));
    return true;
  } catch {
    pending.finish({ error: "Course access was revoked or reduced." });
    return false;
  }
}

const message = z.strictObject({ target: z.enum(["mac","browser"]), name: z.string().max(60), args: z.unknown() });
const claim = z.strictObject({ target: z.enum(["mac","browser"]) });
const reply = z.strictObject({ claim: z.string().uuid(), result: z.unknown().optional(), error: z.string().max(2000).optional() });
export const courseTools: Area = {
  name: "courseTools",
  ops: {
    access: (room, id: string) => access(room, id),
    grant(room, a: { id: string; access: CourseAccess }) {
      const updated = room.sql.exec("update device_tokens set course_access=? where id=? and revoked_at is null returning id",
        a.access, a.id).toArray().length;
      for (const pending of inbox(room).values()) if (pending.deviceId === a.id) allowed(room, pending);
      return updated > 0;
    },
    request(room, a: z.infer<typeof message> & { deviceId: string }) {
      const map = inbox(room);
      if (map.size >= 24) return { error: "Too many outstanding course requests." };
      let call: CourseCall;
      try { call = parseCourseCall(a.name, a.args, access(room, a.deviceId)); }
      catch (e) { return { error: (e as Error).message.slice(0, 2000) }; }
      const id = crypto.randomUUID();
      return new Promise<Answer>(resolve => {
        const finish = (answer: Answer) => {
          clearTimeout(timeout);
          map.delete(id);
          resolve(answer);
        };
        const timeout = setTimeout(() => finish({ error: map.get(id)?.claim
          ? "The desktop claimed the call but did not confirm it. Inspect course state before retrying."
          : "No desktop claimed the call. Open or reload the signed-in " + a.target + " and try again." }), 40_000);
        map.set(id, { deviceId: a.deviceId, target: a.target, call, finish });
        room.sendDevices({ t: "job", courseRequest: a.target });
        if (a.target === "mac") room.sendBridges({ t: "course" });
      });
    },
    claim(room, a: { id: string; target: string }) {
      const row = inbox(room).get(a.id);
      if (!row || row.target !== a.target || row.claim || !allowed(room, row)) return null;
      row.claim = crypto.randomUUID();
      return { call: row.call, claim: row.claim };
    },
    reply(room, a: z.infer<typeof reply> & { id: string }) {
      const row = inbox(room).get(a.id);
      if (!row || row.claim !== a.claim || !allowed(room, row)) return false;
      row.finish(a.error ? { error: a.error } : { result: a.result });
      return true;
    },
  },
  routes: [
    { method: "PUT", path: "/api/tokens/:id/courses", auth: "session", async handler(ctx) {
      const level = z.strictObject({ access: z.enum(courseLevels) }).safeParse(await ctx.req.json().catch(() => null));
      if (!level.success) return error(400, "Choose a course permission.");
      return await ctx.room("courseTools", "grant", { id: ctx.params.id, ...level.data }) ? json(level.data) : error(404, "No active token");
    } },
    { method: "GET", path: "/api/bridge/courses", auth: "device", async handler(ctx) {
      if (ctx.caller?.kind !== "device") return error(403, "Device required");
      return json({ access: await ctx.room("courseTools", "access", ctx.caller.deviceId) });
    } },
    { method: "POST", path: "/api/bridge/courses", auth: "device", async handler(ctx) {
      if (ctx.caller?.kind !== "device") return error(403, "Device required");
      const raw = await ctx.req.text();
      if (raw.length > 400_000) return error(413, "Course request too large.");
      const input = message.safeParse(await new Response(raw).json().catch(() => null));
      if (!input.success) return error(400, "Invalid course request.");
      const answer = await ctx.room<Answer>("courseTools", "request", { ...input.data, deviceId: ctx.caller.deviceId });
      return json(answer, answer.error ? 409 : 200);
    } },
    { method: "POST", path: "/api/course-tools/:id/claim", auth: "session", async handler(ctx) {
      const input = claim.safeParse(await ctx.req.json().catch(() => null));
      if (!input.success) return error(400, "Choose a desktop.");
      const result = await ctx.room("courseTools", "claim", { id: ctx.params.id, ...input.data });
      return result ? json(result) : error(409, "Already claimed or expired.");
    } },
    { method: "POST", path: "/api/course-tools/:id/reply", auth: "session", async handler(ctx) {
      const raw = await ctx.req.text();
      if (raw.length > 1_500_000) return error(413, "Course reply too large.");
      const input = reply.safeParse(await new Response(raw).json().catch(() => null));
      if (!input.success) return error(400, "Invalid reply.");
      return await ctx.room("courseTools", "reply", { id: ctx.params.id, ...input.data }) ? json({ ok: true }) : error(409, "Claim expired.");
    } },
  ],
};
