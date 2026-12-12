import { z } from "zod";
import { error, json, type Area, type RoomContext } from "./types";

// Canonical layout artifacts (docs/native-app-plan.md §6.2, step 4.3): for one layout revision of a
// section's printed content (src/lib/layout-revision.ts), the vector PDF its first producer drew and
// the geometry that goes with it (heights, block tops, tap regions, text runs). Every device with ink
// on that revision draws this one, so handwriting stays where it was written.
//
// Write-once: the first producer for a revision wins (the room claims it, one request at a time),
// a later one is told which producer's to fetch instead. The bytes never change under a revision,
// so devices cache them forever. Kept for good: they are small, and an old annotated page must stay
// drawable however old.

export const MAX_ARTIFACT_PDF_BYTES = 24 * 1024 * 1024;
const MAX_GEOMETRY_BYTES = 4 * 1024 * 1024;
/** A claim whose upload never finished (a crash mid-write) is taken over after this. */
const STALE_CLAIM_MS = 2 * 60_000;

const revision = z.string().regex(/^[a-f0-9]{32}$/);
const rect = { x: z.number(), y: z.number(), w: z.number().nonnegative(), h: z.number().nonnegative() };
export const artifactGeometry = z.object({
  v: z.literal(1),
  /** Who laid it out: engine and renderer version, e.g. "webkit-mac:3f2a…", "native-ios:1". */
  producer: z.string().min(1).max(120),
  /** Section units (PAGE_WIDTH wide); the PDF's page is this size. */
  width: z.number().positive(),
  /** `contentH` in SectionView.tsx: the content column's height, which sets the section's. */
  contentHeight: z.number().nonnegative(),
  /** The drawn height, which also covers the annotation column's prompts. */
  snapshotHeight: z.number().nonnegative(),
  /** Each block's top and height, in order (the parity monitor and "Questions only" read these). */
  blocks: z.array(z.object({ i: z.number().int().nonnegative(), y: z.number(), h: z.number().nonnegative() })).max(5000).default([]),
  /** What a finger can do where: reveal, fold, source, clip, link, sheet… with the data to do it. */
  actions: z.array(z.object({ kind: z.string().min(1).max(40), ...rect, data: z.record(z.string(), z.unknown()).optional() })).max(5000).default([]),
  /** Text as laid out, line by line, for search and the AI. */
  text: z.array(z.object({ ...rect, t: z.string().max(4000) })).max(50_000).default([]),
});
export type ArtifactGeometry = z.infer<typeof artifactGeometry>;

const putBody = z.object({ geometry: artifactGeometry, pdf: z.string().min(8) });

interface Row extends Record<string, string | number | null> {
  rev: string; producer: string; size: number; ready: number; created_at: number;
}

/** Object keys: artifacts/<sha256(owner)>/<rev>.pdf and .json. */
async function keys(owner: string, rev: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(owner.toLowerCase()));
  const dir = `artifacts/${[...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("")}`;
  return { pdf: `${dir}/${rev}.pdf`, geometry: `${dir}/${rev}.json` };
}

const fromBase64 = (s: string) => {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const isPdf = (b: Uint8Array) => b.length >= 5 && [37, 80, 68, 70, 45].every((v, i) => b[i] === v);

export const artifacts: Area = {
  name: "artifacts",
  schema: [
    `create table if not exists layout_artifacts (rev text primary key, producer text not null, size integer not null,
       ready integer not null default 0, created_at integer not null)`,
  ],
  ops: {
    /** Claims a revision for a producer: "claimed", or the existing artifact's state. */
    claim(room: RoomContext, a: { rev: string; producer: string; size: number }) {
      return room.transaction(() => {
        const row = room.sql.exec<Row>("select * from layout_artifacts where rev = ?", a.rev).toArray()[0];
        if (row && (row.ready || room.now() - row.created_at < STALE_CLAIM_MS)) return { status: row.ready ? "exists" : "busy", producer: row.producer };
        room.sql.exec(
          "insert into layout_artifacts (rev, producer, size, ready, created_at) values (?, ?, ?, 0, ?) on conflict (rev) do update set producer = excluded.producer, size = excluded.size, ready = 0, created_at = excluded.created_at",
          a.rev, a.producer, a.size, room.now());
        return { status: "claimed" };
      });
    },
    ready(room: RoomContext, a: { rev: string }) {
      room.sql.exec("update layout_artifacts set ready = 1 where rev = ?", a.rev);
    },
    release(room: RoomContext, a: { rev: string }) {
      room.sql.exec("delete from layout_artifacts where rev = ? and ready = 0", a.rev);
    },
    get(room: RoomContext, a: { rev: string }) {
      const row = room.sql.exec<Row>("select * from layout_artifacts where rev = ? and ready = 1", a.rev).toArray()[0];
      return row ? { rev: row.rev, producer: row.producer, size: row.size, createdAt: new Date(row.created_at).toISOString() } : null;
    },
    /** Which of these revisions have an artifact, and whose. */
    have(room: RoomContext, a: { revs: string[] }) {
      const out: Record<string, string> = {};
      for (let i = 0; i < a.revs.length; i += 100) {
        const part = a.revs.slice(i, i + 100);
        for (const r of room.sql.exec<Row>(`select rev, producer from layout_artifacts where ready = 1 and rev in (${part.map(() => "?").join(",")})`, ...part).toArray()) out[r.rev] = r.producer;
      }
      return out;
    },
  },
  routes: [
    {
      method: "POST", path: "/api/artifacts/have", auth: "session",
      async handler(ctx) {
        const parsed = z.object({ revs: z.array(revision).max(1000) }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "revs must be up to 1000 layout revisions");
        return json({ have: await ctx.room<Record<string, string>>("artifacts", "have", { revs: parsed.data.revs }) });
      },
    },
    {
      // The geometry, with who made it; the PDF is at /pdf.
      method: "GET", path: "/api/artifacts/:rev", auth: "session",
      async handler(ctx) {
        const bucket = ctx.env.FILES;
        if (!bucket) return error(503, "file storage is not configured");
        const { rev } = ctx.params;
        if (!revision.safeParse(rev).success) return error(400, "invalid layout revision");
        if (!(await ctx.room("artifacts", "get", { rev }))) return error(404, "no artifact for this revision");
        const object = await bucket.get((await keys(ctx.caller!.login, rev)).geometry);
        if (!object) return error(404, "no artifact for this revision");
        // A revision's artifact never changes once made.
        return new Response(object.body, { headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=31536000, immutable" } });
      },
    },
    {
      method: "GET", path: "/api/artifacts/:rev/pdf", auth: "session",
      async handler(ctx) {
        const bucket = ctx.env.FILES;
        if (!bucket) return error(503, "file storage is not configured");
        const { rev } = ctx.params;
        if (!revision.safeParse(rev).success) return error(400, "invalid layout revision");
        if (!(await ctx.room("artifacts", "get", { rev }))) return error(404, "no artifact for this revision");
        const object = await bucket.get((await keys(ctx.caller!.login, rev)).pdf);
        if (!object) return error(404, "no artifact for this revision");
        return new Response(object.body, { headers: { "Content-Type": "application/pdf", "Content-Length": String(object.size), "Cache-Control": "private, max-age=31536000, immutable" } });
      },
    },
    {
      // Write-once: 201 for the first producer, 409 with the existing producer for any later one.
      method: "PUT", path: "/api/artifacts/:rev", auth: "session",
      async handler(ctx) {
        const bucket = ctx.env.FILES;
        if (!bucket) return error(503, "file storage is not configured");
        const { rev } = ctx.params;
        if (!revision.safeParse(rev).success) return error(400, "invalid layout revision");
        const parsed = putBody.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, `invalid artifact: ${parsed.error.issues.slice(0, 3).map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
        let pdf: Uint8Array;
        try { pdf = fromBase64(parsed.data.pdf); } catch { return error(400, "pdf must be base64"); }
        if (!isPdf(pdf)) return error(400, "not a PDF");
        if (pdf.length > MAX_ARTIFACT_PDF_BYTES) return error(413, "artifact PDF too large");
        const geometry = JSON.stringify(parsed.data.geometry);
        if (geometry.length > MAX_GEOMETRY_BYTES) return error(413, "artifact geometry too large");
        const claim = await ctx.room<{ status: string; producer?: string }>("artifacts", "claim", { rev, producer: parsed.data.geometry.producer, size: pdf.length });
        if (claim.status !== "claimed") return json({ error: "this revision already has an artifact", producer: claim.producer, status: claim.status }, 409);
        try {
          const k = await keys(ctx.caller!.login, rev);
          await Promise.all([
            bucket.put(k.pdf, pdf, { httpMetadata: { contentType: "application/pdf" } }),
            bucket.put(k.geometry, geometry, { httpMetadata: { contentType: "application/json" } }),
          ]);
        } catch (e) {
          console.warn("artifact upload failed", e);
          await ctx.room("artifacts", "release", { rev });
          return error(502, "storage failed; try again");
        }
        await ctx.room("artifacts", "ready", { rev });
        return json({ rev, producer: parsed.data.geometry.producer }, 201);
      },
    },
  ],
};
