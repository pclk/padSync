import { z } from "zod";
import { modelEfforts } from "../../../bridge/model-efforts";
import { BUILTIN_PRICES, parsePriceList, type PricingResponse } from "../../../src/lib/chat-cost";
import type { AccountUsage, CatalogAccount, CatalogResponse, Turn, UsageResponse } from "../../../src/lib/chat-types";
import { MAX_STEP_OUTCOME, MAX_STEP_OUTPUT, MAX_STEP_THINKING, RUN_PHASES } from "../../../src/lib/run-steps";
import type { SyncConfig } from "../../../src/lib/sync-policy";
import { allowedLogin, equal, isTestMultiRoom, makeToken, sign, TEST_ROOM_RE } from "../auth";
import { AGENTS, BRIDGE_FEATURES, MAX_RESULT_BYTES, claimIdSchema, iso, jobUpdateSchema, parse, picturesSchema, type ClaimedJob, type UpdateResult } from "./jobs";
import { bearerToken, hashToken, isWellFormedToken, type DeviceToken } from "./tokens";
import { error, json, type ApiContext, type Area, type Env, type RoomContext } from "./types";

// The Mac bridge's API: it claims jobs, streams their answers back,
// fetches uploaded inputs, and reports which logins and models it has (the chat's model picker).
// Every route takes the bridge's device token; /api/bridge/live also takes a live pass.

// A live pass lets the bridge renew its socket ticket without its token being looked up. It only
// unlocks a ticket for a socket that hears "a job was queued", so a pass outliving a revoked token
// for a few hours is harmless. Signed with SYNC_SECRET, like the tickets (worker/src/auth.ts), and
// with its own field, so no ticket or server token passes as one and it passes as none of them.
const LIVE_PASS_MS = 6 * 3_600_000;
/** Sent by the bridge with its live renewals (bridge/lib.ts BridgeApi.live). */
export const LIVE_PASS_HEADER = "x-padsync-live-pass";
const BRIDGE_TICKET_MS = 2 * 60_000;

export const createLivePass = (deviceId: string, env: Env) => makeToken({ live: deviceId, exp: Date.now() + LIVE_PASS_MS }, env.SYNC_SECRET);

/** The device a live pass was issued to, or null when it is missing, forged or expired. */
export async function livePassDevice(pass: string | null, env: Env): Promise<string | null> {
  if (!pass || !env.SYNC_SECRET) return null;
  const [payload, sig] = pass.split(".");
  if (!payload || !sig || !equal(sig, await sign(payload, env.SYNC_SECRET))) return null;
  try {
    const body = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    if (["login", "ws", "bridge"].some((f) => body[f] !== undefined)) return null;
    return typeof body.live === "string" && typeof body.exp === "number" && body.exp > Date.now() ? body.live : null;
  } catch {
    return null;
  }
}

/** The bridge's socket ticket ({bridge, exp}, two minutes): the socket hears job and course wake-ups. */
export const createBridgeTicket = (env: Env, login = allowedLogin(env)) => makeToken({ bridge: login.toLowerCase(), exp: Date.now() + BRIDGE_TICKET_MS }, env.SYNC_SECRET);

const text = (max: number) => z.string().trim().min(1).max(max);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/;
const EFFORT = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);

const modelSchema = z.object({
  id: z.string().regex(ID_RE),
  label: text(60),
  description: text(200).optional(),
  badge: text(60).optional(),
  more: z.boolean().optional(),
  efforts: z.array(EFFORT).max(6).optional(),
  defaultEffort: EFFORT.optional().catch(undefined),
  contextWindow: z.number().int().positive().max(100_000_000).optional(),
});

/** What the bridge found in ~/.claude and the ~/.codex* homes (bridge/catalog.ts). */
export const catalogSchema = z.object({
  accounts: z
    .array(
      z.object({
        id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/),
        agent: z.enum(AGENTS),
        label: text(60),
        detail: text(160).optional(),
        defaultModel: z.string().regex(ID_RE).optional().catch(undefined),
        defaultEffort: EFFORT.optional().catch(undefined),
        models: z.array(modelSchema).max(40),
        bridge: z.object({
          library: z.boolean(), python: z.boolean(), web: z.boolean(), warm: z.boolean(),
          canvas: z.boolean(), panopto: z.boolean(), calendar: z.boolean(), speech: z.boolean(), lectern: z.boolean(),
          firstTextMs: z.number().int().nonnegative().optional(),
        }).optional(),
      }).transform(account => ({
        ...account,
        models: account.models.map(model => ({
          ...model,
          ...modelEfforts(account.agent, model.id, model.efforts, model.defaultEffort),
        })),
      })),
    )
    .max(12),
});

/** Each Claude and Codex login's plan usage (bridge/usage.ts). */
export const usageSchema = z.object({
  accounts: z
    .array(
      z.object({
        account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/),
        agent: z.enum(["claude", "codex"]),
        at: z.number().int().positive(),
        windows: z
          .array(
            z.object({
              id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
              label: text(40),
              usedPercent: z.number().min(0).max(100),
              windowMins: z.number().int().positive().max(1_000_000).optional(),
              resetsAt: z.number().int().positive().optional(),
            }),
          )
          .max(8),
        limited: z.boolean().optional(),
        plan: text(40).optional(),
      }),
    )
    .max(12),
});

/** A lead's sub-agent cards (bridge/harness.ts). */
const subtaskSchema = z.object({
  // A chat turn's sub-agents are t1, t2…; a pipeline step's are prefixed with the step (a12t1).
  id: z.string().regex(/^(a\d{1,4})?t\d{1,3}$/),
  title: text(80),
  agent: z.enum(AGENTS),
  account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/),
  model: z.string().regex(ID_RE),
  effort: EFFORT.optional(),
  status: z.enum(["queued", "running", "done", "error", "cancelled"]),
  background: z.boolean().optional(),
  progress: z.string().max(1000).optional(),
  output: z.string().max(20_000).optional(),
  error: z.string().max(2000).optional(),
  createdAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().optional(),
  endedAt: z.number().int().nonnegative().optional(),
});
const subtasksSchema = z.object({ claimId: claimIdSchema.optional(), subtasks: z.array(subtaskSchema).max(12) });
/**
 * A course pipeline's AI steps (bridge/steps.ts, src/lib/run-steps.ts): one card per model call, with
 * what it was given, its thinking and text as they stream, what it wrote and what code kept of it.
 */
const runStepSchema = subtaskSchema.extend({
  id: z.string().regex(/^a\d{1,4}$/),
  phase: z.enum(RUN_PHASES).optional(),
  source: z.object({ id: z.string().min(1).max(250), name: z.string().min(1).max(1024) }).optional(),
  thinking: z.string().max(MAX_STEP_THINKING).optional(),
  output: z.string().max(MAX_STEP_OUTPUT).optional(),
  outcome: z.string().max(MAX_STEP_OUTCOME).optional(),
  inputs: z.array(z.object({ name: z.string().min(1).max(120), chars: z.number().int().nonnegative() })).max(24).optional(),
});
const runStepsSchema = z.object({ claimId: claimIdSchema.optional(), steps: z.array(runStepSchema).max(12) });
const followUpSchema = z.object({ studyPack: z.boolean().optional(), claimId: claimIdSchema.optional(), results: z.string().min(1).max(1_000_000), subtasks: z.array(z.string().max(10)).max(12) });

const claimSchema = z.object({
  courseOnly: z.boolean().optional(),
  agents: z.array(z.enum(AGENTS)).min(1).max(AGENTS.length),
  info: z.object({ hostname: z.string().max(100).optional(), version: z.string().max(40).optional() }).optional(),
  /** Job kinds this bridge understands besides questions (unknown ones are ignored). */
  features: z.array(z.string().max(40)).max(20).optional(),
  /** Courses (their folder ids) this bridge is running a course job for: their other course jobs wait. */
  busy: z.array(z.string().max(100)).max(20).optional(),
  /** Only this notebook's jobs (the two-device checks claim their own run's job; real bridges omit it). */
  notebookId: z.string().min(1).max(200).optional(),
});

// LiteLLM keeps a public list of per-token API prices for Anthropic and OpenAI models.
const PRICE_LIST = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const FRESH_MS = 12 * 60 * 60_000;
// One copy per isolate; the list is ~5 MB.
let cached: PricingResponse | null = null;
let cachedAt = 0;

async function loadPrices(env?: Env): Promise<PricingResponse> {
  if (env && isTestMultiRoom(env)) return cached ?? { prices: BUILTIN_PRICES, source: "builtin", updatedAt: new Date().toISOString() };
  if (cached && Date.now() - cachedAt < FRESH_MS) return cached;
  try {
    const res = await fetch(PRICE_LIST, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`price list: ${res.status}`);
    const prices = parsePriceList(await res.json());
    if (!Object.keys(prices).length) throw new Error("price list: no models");
    cached = { prices: { ...BUILTIN_PRICES, ...prices }, source: "pulled", updatedAt: new Date().toISOString() };
    cachedAt = Date.now();
    return cached;
  } catch {
    // Keep the last good copy; failing that, the shipped Claude prices.
    return cached ?? { prices: BUILTIN_PRICES, source: "builtin", updatedAt: new Date().toISOString() };
  }
}

/** Forgets the cached price list (tests). */
export const resetPricesForTests = () => {
  cached = null;
  cachedAt = 0;
};

const device = (ctx: ApiContext) => ctx.caller as Extract<ApiContext["caller"], { kind: "device" }>;

// Lectern (bridge/lectern.ts): the bridge serves the Mac's lecture library through a Cloudflare tunnel and
// reports the tunnel's address here. padSync's Lecture tab asks for that address and a ticket to show it. The
// ticket is signed with the reporting bridge's token hash, which only that bridge (holding the token) can
// recompute, so no secret has to be shared with the Mac and a revoked token stops opening the lectures.
const LECTERN_TICKET_MS = 12 * 3_600_000;
/** The bridge repeats its address every 10 minutes; one not heard for longer than this is gone. */
const LECTERN_FRESH_MS = 30 * 60_000;
const lecternSchema = z.object({ url: z.string().url().max(300).refine((u) => u.startsWith("https://"), "https only").nullable() });

export interface LecternHost {
  url: string | null;
  ticket?: string;
  exp?: number;
  device?: string;
  updatedAt?: string;
}

export const bridge: Area = {
  name: "bridge",
  schema: [
    "create table if not exists lectern_hosts (device_id text primary key, url text not null, updated_at integer not null)",
    "create table if not exists account_usage (account text primary key, device_id text not null, usage text not null, updated_at integer not null)",
  ],
  ops: {
    saveLectern(room: RoomContext, a: { deviceId: string; url: string | null }) {
      if (a.url) room.sql.exec("insert or replace into lectern_hosts (device_id, url, updated_at) values (?, ?, ?)", a.deviceId, a.url, room.now());
      else room.sql.exec("delete from lectern_hosts where device_id = ?", a.deviceId);
      return null;
    },
    /** The newest address an active bridge reported recently, and that bridge's token hash to sign with. */
    loadLectern(room: RoomContext) {
      const r = room.sql.exec<{ url: string; at: number; hash: string; name: string }>(
        `select h.url, h.updated_at as at, t.token_hash as hash, t.name from lectern_hosts h join device_tokens t on t.id = h.device_id
          where t.revoked_at is null and h.updated_at > ? order by h.updated_at desc limit 1`,
        room.now() - LECTERN_FRESH_MS,
      ).toArray()[0];
      return r ?? null;
    },
    /** The bridge sends its logins and models at start-up and whenever they change; the newest wins. */
    saveCatalog(room: RoomContext, a: { deviceId: string; accounts: CatalogAccount[] }) {
      room.sql.exec("update device_tokens set catalog = ?, catalog_at = ? where id = ?", JSON.stringify(a.accounts), room.now(), a.deviceId);
      return null;
    },
    /** The newest reading of each login wins, whichever bridge sent it. */
    saveUsage(room: RoomContext, a: { deviceId: string; accounts: AccountUsage[] }) {
      room.transaction(() => {
        for (const u of a.accounts) {
          room.sql.exec(
            `insert into account_usage (account, device_id, usage, updated_at) values (?, ?, ?, ?)
              on conflict (account) do update set device_id = excluded.device_id, usage = excluded.usage, updated_at = excluded.updated_at
              where excluded.updated_at >= account_usage.updated_at`,
            u.account, a.deviceId, JSON.stringify(u), u.at,
          );
        }
      });
      return null;
    },
    loadUsage(room: RoomContext): UsageResponse {
      const rows = room.sql.exec<{ usage: string }>(
        "select u.usage from account_usage u join device_tokens t on t.id = u.device_id where t.revoked_at is null order by u.account",
      ).toArray();
      return { accounts: rows.map((r) => parse<AccountUsage | null>(r.usage, null)).filter((u): u is AccountUsage => !!u) };
    },
    loadCatalog(room: RoomContext): CatalogResponse {
      const r = room.sql.exec<{ catalog: string; at: number }>(
        "select catalog, catalog_at as at from device_tokens where revoked_at is null and catalog is not null order by catalog_at desc limit 1",
      ).toArray()[0];
      return r ? { accounts: parse(r.catalog, null), updatedAt: iso(r.at) } : { accounts: null, updatedAt: null };
    },
  },
  routes: [
    {
      // The bridge polls this; a claim doubles as its heartbeat (device_tokens.last_used_at).
      method: "POST", path: "/api/bridge/claim", auth: "device",
      async handler(ctx) {
        const parsed = claimSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, `agents: non-empty list of ${AGENTS.join("|")}`);
        const features = (parsed.data.features ?? []).filter((f) => (BRIDGE_FEATURES as readonly string[]).includes(f));
        const { deviceId } = device(ctx);
        const [job, config] = await Promise.all([
          ctx.room<ClaimedJob | null>("jobs", "claim", { deviceId, agents: parsed.data.agents, features, info: parsed.data.info, busy: parsed.data.busy, courseOnly: parsed.data.courseOnly, notebookId: parsed.data.notebookId }),
          ctx.room<SyncConfig>("account", "syncConfig"),
        ]);
        // serverTime lets the bridge line its clock up with ours for latency traces; livePass lets it
        // renew its socket ticket without a token lookup (/api/bridge/live); flushMs is how often to
        // send reply text (the performance preset, src/lib/sync-policy.ts).
        return json({ job, serverTime: Date.now(), livePass: await createLivePass(deviceId, ctx.env), flushMs: config.bridgeFlushMs });
      },
    },
    {
      // Lets the bridge check its token without claiming a job.
      method: "GET", path: "/api/bridge/whoami", auth: "device",
      handler: (ctx) => json({ device: { id: device(ctx).deviceId, name: device(ctx).deviceName } }),
    },
    {
      // Progress and completion. Responds {cancelled: true} when the user cancelled, so the bridge stops the agent.
      method: "POST", path: "/api/bridge/jobs/:id", auth: "device",
      async handler(ctx) {
        const parsed = jobUpdateSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.issues.map((i) => i.message).join("; "));
        const r = await ctx.room<UpdateResult>("jobs", "update", { id: ctx.params.id, deviceId: device(ctx).deviceId, u: parsed.data });
        if (r.ok) return json({ status: r.status, cancelled: false });
        if (r.reason === "cancelled") return json({ status: "cancelled", cancelled: true });
        if (r.reason === "result_too_large") return error(400, `files may total at most ${MAX_RESULT_BYTES} bytes`);
        return error(409, "job is not running on this device");
      },
    },
    {
      method: "POST", path: "/api/bridge/jobs/:id/library", auth: "device",
      async handler(ctx) {
        const parsed = z.object({ claimId: claimIdSchema, query: z.string().trim().min(2).max(200), fingerprints: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(12).default([]) }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "A search phrase and job lease are required");
        const results = await ctx.room("jobs", "library", { id: ctx.params.id, deviceId: device(ctx).deviceId, ...parsed.data });
        return results === null ? error(403, "Library access unavailable") : json(results);
      },
    },
    {
      // A running job's uploads, one part at a time.
      method: "GET", path: "/api/bridge/jobs/:id/inputs", auth: "device",
      async handler(ctx) {
        const path = ctx.url.searchParams.get("path") ?? "";
        const part = Number(ctx.url.searchParams.get("part"));
        if (!path || !Number.isInteger(part) || part < 0) return error(400, "path and part required");
        const claimId = ctx.url.searchParams.get("claimId") ?? undefined;
        if (claimId !== undefined && !claimIdSchema.safeParse(claimId).success) return error(400, "bad claimId");
        const data = await ctx.room<string | null>("jobs", "getInput", { id: ctx.params.id, deviceId: device(ctx).deviceId, claimId, path, part });
        return data === null ? error(404, "no such part, or the job is not running on this device") : json({ data });
      },
    },
    {
      method: "POST", path: "/api/bridge/catalog", auth: "device",
      async handler(ctx) {
        const parsed = catalogSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.message);
        await ctx.room("bridge", "saveCatalog", { deviceId: device(ctx).deviceId, accounts: parsed.data.accounts });
        return json({ ok: true });
      },
    },
    {
      // A lead's sub-agent cards as they change; the answer names any the student cancelled.
      method: "POST", path: "/api/bridge/jobs/:id/subtasks", auth: "device",
      async handler(ctx) {
        const parsed = subtasksSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.message);
        const r = await ctx.room<{ ok: boolean; cancel: string[] }>("jobs", "saveSubtasks", { id: ctx.params.id, deviceId: device(ctx).deviceId, claimId: parsed.data.claimId, subtasks: parsed.data.subtasks });
        return r.ok ? json({ ok: true, cancel: r.cancel }) : error(409, "the job isn't claimed by this device");
      },
    },
    {
      method: "POST", path: "/api/bridge/jobs/:id/workspace", auth: "device",
      async handler(ctx) {
        const b = z.object({ claimId: claimIdSchema, key: z.string().regex(/^(?:usage|recovery|(?:page|call)\/.{1,250})$/).optional(), data: z.string().max(1_900_000).optional() }).safeParse(await ctx.req.json().catch(() => null));
        if (!b.success || (b.data.data && new TextEncoder().encode(b.data.data).length > 1_950_000)) return error(400, "Invalid pipeline artifact");
        const r = await ctx.room("jobs", "workspace", { id: ctx.params.id, deviceId: device(ctx).deviceId, ...b.data });
        return r ? json(r) : error(409, "Workspace storage full or job no longer claimed");
      },
    },
    {
      // A course run's pictures, apart from its pages (bridge/pictures.ts).
      method: "POST", path: "/api/bridge/jobs/:id/pictures", auth: "device",
      async handler(ctx) {
        const b = z.object({ claimId: claimIdSchema, pictures: picturesSchema }).safeParse(await ctx.req.json().catch(() => null));
        if (!b.success) return error(400, b.error.message);
        const r = await ctx.room("jobs", "addPictures", { id: ctx.params.id, deviceId: device(ctx).deviceId, ...b.data });
        return r ? json(r) : error(409, "Picture storage full or job no longer claimed");
      },
    },
    {
      // A course pipeline's AI steps, as they stream (bridge/steps.ts).
      method: "POST", path: "/api/bridge/jobs/:id/steps", auth: "device",
      async handler(ctx) {
        const parsed = runStepsSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.message);
        const r = await ctx.room<{ ok: boolean; cancel: string[] }>("jobs", "saveSubtasks", { id: ctx.params.id, deviceId: device(ctx).deviceId, claimId: parsed.data.claimId, subtasks: parsed.data.steps });
        return r.ok ? json({ ok: true, cancel: r.cancel }) : error(409, "the job isn't claimed by this device");
      },
    },
    {
      // Background sub-agents' answers, back to their lead as a new turn of its chat.
      method: "POST", path: "/api/bridge/jobs/:id/followup", auth: "device",
      async handler(ctx) {
        const parsed = followUpSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.message);
        const turn = await ctx.room<Turn | null>("chat", "followUp", { jobId: ctx.params.id, deviceId: device(ctx).deviceId, claimId: parsed.data.claimId, results: parsed.data.results, studyPack: parsed.data.studyPack, count: Math.max(1, parsed.data.subtasks.length) });
        return turn ? json({ ok: true, turn: turn.turn }) : error(409, "not a chat turn this device claimed, or its chat is gone");
      },
    },
    {
      method: "POST", path: "/api/bridge/usage", auth: "device",
      async handler(ctx) {
        const parsed = usageSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.message);
        await ctx.room("bridge", "saveUsage", { deviceId: device(ctx).deviceId, accounts: parsed.data.accounts });
        return json({ ok: true });
      },
    },
    {
      // How the bridge hears of a new job at once instead of at its next poll: a ticket for its socket
      // to this room (bridge/room.ts), which says {t: "jobs"} whenever one is queued. With a live pass
      // (from the last claim) the token isn't looked up.
      method: "POST", path: "/api/bridge/live", auth: "none",
      async handler(ctx) {
        let deviceId = await livePassDevice(ctx.req.headers.get(LIVE_PASS_HEADER), ctx.env);
        if (!deviceId) {
          const token = bearerToken(ctx.req.headers);
          const found = token && isWellFormedToken(token) ? await ctx.room<DeviceToken | null>("tokens", "verify", { hash: await hashToken(token) }) : null;
          if (!found) return error(401, "invalid or revoked device token");
          deviceId = found.id;
        }
        const rawRoom = isTestMultiRoom(ctx.env) ? ctx.req.headers.get("x-padsync-test-room")?.toLowerCase() : undefined;
        const bridgeLogin = rawRoom && TEST_ROOM_RE.test(rawRoom) ? rawRoom : allowedLogin(ctx.env);
        const room = { url: `${ctx.url.origin.replace(/^http/, "ws")}/bridge`, ticket: await createBridgeTicket(ctx.env, bridgeLogin) };
        return json({ enabled: false, room, livePass: await createLivePass(deviceId, ctx.env) });
      },
    },
    {
      // Where this Mac's lecture library is reachable (null when the tunnel went down or the bridge stops).
      method: "POST", path: "/api/bridge/lectern", auth: "device",
      async handler(ctx) {
        const parsed = lecternSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "url: an https address or null");
        await ctx.room("bridge", "saveLectern", { deviceId: device(ctx).deviceId, url: parsed.data.url });
        return json({ ok: true });
      },
    },
    {
      // The Lecture tab: the library's address and a ticket for it (sent with every request to the bridge).
      method: "GET", path: "/api/lectern", auth: "session",
      async handler(ctx) {
        const host = await ctx.room<{ url: string; at: number; hash: string; name: string } | null>("bridge", "loadLectern");
        if (!host) return json({ url: null } satisfies LecternHost, 200, { "Cache-Control": "no-store" });
        const exp = Date.now() + LECTERN_TICKET_MS;
        const login = ctx.caller?.login ?? "";
        const body: LecternHost = { url: host.url, ticket: await makeToken({ lectern: login, exp }, host.hash), exp, device: host.name, updatedAt: iso(host.at) ?? undefined };
        return json(body, 200, { "Cache-Control": "no-store" });
      },
    },
    {
      // The chat's model picker: the newest catalog any active bridge sent.
      method: "GET", path: "/api/chat/catalog", auth: "session",
      handler: async (ctx) => json(await ctx.room("bridge", "loadCatalog")),
    },
    {
      // Settings and the model picker: how much of each Claude and Codex login's plan is used.
      method: "GET", path: "/api/chat/usage", auth: "session",
      handler: async (ctx) => json(await ctx.room("bridge", "loadUsage"), 200, { "Cache-Control": "no-store" }),
    },
    {
      method: "GET", path: "/api/chat/pricing", auth: "session",
      handler: async (ctx) => json(await loadPrices(ctx.env), 200, { "Cache-Control": "private, max-age=3600" }),
    },
  ],
};
