import { expect, it } from "vitest";
import { testRoom } from "./helpers/room";

// Device tokens in the Worker's API: same contract as the Next routes they replace (tests/tokens.test.ts).

it("needs a session, and refuses a device token on session routes", async () => {
  const t = testRoom();
  expect((await t.fetch("/api/tokens")).status).toBe(401);
  expect((await t.fetch("/api/tokens", { bearer: "psd_x" })).status).toBe(403);
});

it("creates a token shown once, lists it without the secret, and revokes it", async () => {
  const t = testRoom();
  const created = await t.fetch("/api/tokens", { method: "POST", as: "session", body: JSON.stringify({ name: "Mac" }) });
  expect(created.status).toBe(201);
  const { token, record } = await created.json<{ token: string; record: { id: string } }>();
  expect(token).toMatch(/^psd_[A-Za-z0-9_-]{43}$/);
  expect(record).toMatchObject({ name: "Mac", hint: token.slice(4, 8), createdBy: "pclk", revokedAt: null });
  const list = await (await t.fetch("/api/tokens", { as: "session" })).json<{ tokens: unknown[] }>();
  expect(JSON.stringify(list)).not.toContain(token);
  expect(list.tokens).toHaveLength(1);
  expect((await t.fetch(`/api/tokens/${record.id}`, { method: "DELETE", as: "session" })).status).toBe(204);
  expect((await t.fetch(`/api/tokens/${record.id}`, { method: "DELETE", as: "session" })).status).toBe(404);
});

it("refuses a cross-origin state change and a bad name", async () => {
  const t = testRoom();
  expect((await t.fetch("/api/tokens", { method: "POST", as: "session", headers: { origin: "https://evil.example" }, body: "{}" })).status).toBe(403);
  expect((await t.fetch("/api/tokens", { method: "POST", as: "session", body: JSON.stringify({ name: "" }) })).status).toBe(400);
});

it("verifies a device token by its hash and stops after revocation", async () => {
  const t = testRoom();
  const { token, record } = await (await t.fetch("/api/tokens", { method: "POST", as: "session", body: JSON.stringify({ name: "Mac" }) })).json<{ token: string; record: { id: string } }>();
  const { hashToken } = await import("../worker/src/api/tokens");
  expect((await t.op<{ id: string } | null>("tokens", "verify", { hash: await hashToken(token) }))?.id).toBe(record.id);
  await t.fetch(`/api/tokens/${record.id}`, { method: "DELETE", as: "session" });
  expect(await t.op("tokens", "verify", { hash: await hashToken(token) })).toBeNull();
});

it("answers unknown paths with 404 and wrong methods with 405", async () => {
  const t = testRoom();
  expect((await t.fetch("/api/nope", { as: "session" })).status).toBe(404);
  expect((await t.fetch("/api/tokens", { method: "PATCH", as: "session" })).status).toBe(405);
});

it("imports Postgres rows into allowed tables only, overwriting and dropping unknown columns", async () => {
  const t = testRoom();
  const row = { id: "j1", agent: "claude", question: "q", created_at: 1, updated_at: 1, nope: "x" };
  expect(await t.op("migrate", "importTable", { table: "jobs", rows: [row] })).toBe(1);
  expect(await t.op("migrate", "importTable", { table: "jobs", rows: [{ ...row, question: "q2" }] })).toBe(1);
  expect(t.room.sql.exec<{ question: string }>("select question from jobs").toArray()[0].question).toBe("q2");
  await expect(t.op("migrate", "importTable", { table: "device_tokens", rows: [] })).rejects.toThrow(/can't import/);
});
