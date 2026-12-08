import { expect, it } from "vitest";
import { fakeR2 } from "./helpers/r2";
import { testRoom, type TestRoom } from "./helpers/room";

// Canonical layout artifacts (worker/src/api/artifacts.ts, plan 4.3): write-once per layout
// revision, the first producer wins, and every device reads that one.

const rev = "0123456789abcdef0123456789abcdef";
const pdf = btoa("%PDF-1.7\n% a tiny page\n%%EOF");
const geometry = (producer: string) => ({ v: 1, producer, width: 1376, contentHeight: 420, snapshotHeight: 460, blocks: [{ i: 0, y: 32, h: 120 }], actions: [{ kind: "reveal", x: 56, y: 200, w: 300, h: 40, data: { block: 1 } }], text: [{ x: 56, y: 40, w: 500, h: 24, t: "Evaluate the integral" }] });

function setup() {
  const r2 = fakeR2();
  return { t: testRoom({ FILES: r2 as unknown as R2Bucket }), r2 };
}
const put = (t: TestRoom, body: unknown, r = rev) => t.fetch(`/api/artifacts/${r}`, { method: "PUT", as: "session", body: JSON.stringify(body) });

it("stores the first producer's artifact and refuses a second, naming the first", async () => {
  const { t } = setup();
  expect((await put(t, { geometry: geometry("webkit-mac:abc"), pdf })).status).toBe(201);
  const second = await put(t, { geometry: geometry("native-ios:1"), pdf });
  expect(second.status).toBe(409);
  expect(await second.json()).toMatchObject({ producer: "webkit-mac:abc", status: "exists" });

  const got = await t.fetch(`/api/artifacts/${rev}`, { as: "session" });
  expect(got.status).toBe(200);
  expect(await got.json()).toMatchObject({ producer: "webkit-mac:abc", contentHeight: 420, actions: [{ kind: "reveal" }] });
  const bytes = await t.fetch(`/api/artifacts/${rev}/pdf`, { as: "session" });
  expect(bytes.headers.get("content-type")).toBe("application/pdf");
  expect(await bytes.text()).toBe(atob(pdf));

  const have = await t.fetch("/api/artifacts/have", { method: "POST", as: "session", body: JSON.stringify({ revs: [rev, "f".repeat(32)] }) });
  expect(await have.json()).toEqual({ have: { [rev]: "webkit-mac:abc" } });
});

it("needs a session, a revision, a PDF and valid geometry", async () => {
  const { t } = setup();
  expect((await t.fetch(`/api/artifacts/${rev}`)).status).toBe(401);
  expect((await t.fetch(`/api/artifacts/${rev}`, { as: "session" })).status).toBe(404);
  expect((await put(t, { geometry: geometry("x"), pdf }, "not-a-rev")).status).toBe(400);
  expect((await put(t, { geometry: geometry("x"), pdf: btoa("<html>not a pdf") })).status).toBe(400);
  expect((await put(t, { geometry: { ...geometry("x"), v: 2 }, pdf })).status).toBe(400);
  expect((await put(t, { geometry: geometry("x"), pdf }, rev)).status).toBe(201);
});

it("takes over a claim whose upload never finished, but not one still under way", async () => {
  const { t } = setup();
  const start = Date.UTC(2026, 11, 8);
  t.setNow(start);
  expect(await t.op("artifacts", "claim", { rev, producer: "crashed", size: 10 })).toEqual({ status: "claimed" });
  expect((await put(t, { geometry: geometry("next"), pdf })).status).toBe(409);
  t.setNow(start + 3 * 60_000);
  expect((await put(t, { geometry: geometry("next"), pdf })).status).toBe(201);
});

it("lets a failed write be tried again", async () => {
  const { t, r2 } = setup();
  const original = r2.put.bind(r2);
  let fail = true;
  (r2 as { put: typeof r2.put }).put = (async (...a: Parameters<typeof r2.put>) => {
    if (fail) { fail = false; throw new Error("R2 down"); }
    return original(...a);
  }) as typeof r2.put;
  expect((await put(t, { geometry: geometry("x"), pdf })).status).toBe(502);
  expect((await put(t, { geometry: geometry("x"), pdf })).status).toBe(201);
});
