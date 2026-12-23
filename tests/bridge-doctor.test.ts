import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
vi.mock("node:child_process", async (actual) => {
  const real = await actual<typeof import("node:child_process")>();
  return { ...real, spawnSync: vi.fn(() => ({ status: 1, stdout: "", stderr: "" })) };
});
import { report, runChecks, type Check } from "../bridge/doctor";

// `padsync-bridge doctor` (bridge/doctor.ts): what this Mac still needs for the pipeline.

describe("doctor", () => {
  it("says to set the bridge up first", async () => {
    expect(await runChecks(null, undefined)).toEqual([expect.objectContaining({ name: "bridge", status: "fail" })]);
  });

  it("counts what's to fix and what's optional", () => {
    const checks: Check[] = [
      { name: "claude", status: "ok", detail: "2.1" },
      { name: "course X", status: "fail", detail: "no folder", fix: "mkdir" },
      { name: "canvas", status: "warn", detail: "not set up" },
    ];
    const r = report(checks);
    expect(r.fails).toBe(1);
    expect(r.text).toContain("✗ course X  no folder\n            → mkdir");
    expect(r.text).toContain("1 thing to fix before the pipeline can run, 1 optional.");
    expect(report([checks[0]]).text).toMatch(/Ready\.$/);
  });

  it("checks the course folder, Canvas's course and the calendar sign-in", async () => {
    const root = await mkdtemp(join(tmpdir(), "padsync-doctor-"));
    await mkdir(join(root, "CS1231S", "Week 5"), { recursive: true });
    await writeFile(join(root, "CS1231S", "Week 5", "notes.pdf"), "x");
    const fetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/users/self")) return Response.json({ name: "Me" });
      if (u.endsWith("/courses/7")) return Response.json({ name: "CS1231S Discrete Structures" });
      if (u.includes("oauth2")) return new Response("{}", { status: 400 });
      return new Response(null, { status: 500 });
    }) as unknown as typeof globalThis.fetch;
    const checks = await runChecks(
      { server: "http://127.0.0.1:1", token: "psd_x", claudeBin: "false", sources: { root }, speech: false, lectern: false, canvas: { base: "https://c", token: "t", courses: { CS1231S: 7 } }, calendar: { clientId: "id", refreshToken: "rt" } },
      "CS1231S",
      { fetch },
    );
    const by = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(by["course CS1231S"]).toMatchObject({ status: "ok", detail: "1 files: 1 readable" });
    expect(by.syllabus).toMatchObject({ status: "warn" });
    expect(by.canvas).toMatchObject({ status: "ok", detail: "CS1231S → CS1231S Discrete Structures" });
    expect(by.calendar).toMatchObject({ status: "fail", detail: "the sign-in expired" });
    expect(by.claude).toMatchObject({ status: "fail" });
    expect(by.bridge).toMatchObject({ status: "fail" });
  }, 60_000);
});
