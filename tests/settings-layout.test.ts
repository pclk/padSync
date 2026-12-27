import "fake-indexeddb/auto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// Settings groups its sections so the everyday ones come first and both Pencil tools sit
// together under Troubleshooting, each saying what it is for.

beforeAll(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) });
  vi.stubGlobal("window", { location: { search: "" }, addEventListener() {}, removeEventListener() {} });
});
afterAll(() => vi.unstubAllGlobals());

const render = async () => {
  const { default: SettingsView } = await import("@/components/SettingsView");
  return renderToStaticMarkup(createElement(SettingsView));
};
const headings = (html: string) => [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
const sections = (html: string) => html.split("<section").slice(1);

it("puts account and everyday settings before the troubleshooting tools", async () => {
  expect(headings(await render())).toEqual(["Account and sync", "Appearance", "Notebook", "Touch gestures", "Lasso", "NUS Canvas", "Troubleshooting"]);
});

it("keeps both Pencil tools in one section, each with its purpose", async () => {
  const html = await render();
  const tools = sections(html).filter((s) => s.includes('href="/pencil-test"') || s.includes('href="/pencil-lab"'));
  expect(tools).toHaveLength(1);
  expect(tools[0]).toContain("Troubleshooting");
  expect(tools[0]).toContain('href="/pencil-test"');
  expect(tools[0]).toContain('href="/pencil-lab"');
  expect(tools[0]).toContain("what Safari sends");
  expect(tools[0]).toContain("how padSync draws it");
});

it("names this browser under Account and keeps its ID under Troubleshooting", async () => {
  const { deviceId } = await import("@/lib/db");
  const html = await render();
  const section = (title: string) => sections(html).find((s) => s.includes(`>${title}</h2>`))!;
  expect(section("Account and sync")).toContain("This device");
  expect(section("Account and sync")).not.toContain(deviceId());
  expect(section("Troubleshooting")).toContain(deviceId());
});

it("tells browsers apart in plain words", async () => {
  const { deviceName } = await import("@/lib/device-name");
  const before = globalThis.navigator;
  try {
    for (const [name, userAgent] of [
      ["Chrome on Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"],
      ["Safari on Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"],
      ["Edge on Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"],
      ["Safari on iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1"],
      ["Browser", ""],
    ]) {
      vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 0 });
      expect(deviceName()).toBe(name);
    }
  } finally {
    vi.stubGlobal("navigator", before);
  }
});

it("has no idle delay now that the layout has no Auto mode", async () => {
  const notebook = sections(await render()).find((s) => s.includes(">Notebook</h2>"))!;
  expect(notebook).not.toContain("Layout idle delay");
  expect(notebook).not.toContain("Auto layout");
});

it("hides signed-in-only sections and sync/server controls in guest mode", async () => {
  const { AccountSettings, visibleSettingsSections } = await import("@/components/SettingsView");
  const guestIds = visibleSettingsSections({ authed: true, guest: true }).map((s) => s.id);
  expect(guestIds).not.toContain("models");
  expect(guestIds).not.toContain("performance");
  expect(guestIds).not.toContain("bridge");

  const signedInIds = visibleSettingsSections({ authed: true, guest: false }).map((s) => s.id);
  expect(signedInIds).toContain("models");
  expect(signedInIds).toContain("performance");
  expect(signedInIds).toContain("bridge");

  const guestHtml = renderToStaticMarkup(
    createElement(AccountSettings, {
      status: { db: true, auth: true, authed: true, guest: true, login: "guest", allowed: "", canvas: { configured: false, expiresAt: null } },
    }),
  );
  expect(guestHtml).toContain("Guest");
  expect(guestHtml).toContain("Leave guest mode");
  expect(guestHtml).toContain("This device");
  expect(guestHtml).not.toContain("Sync now");
  expect(guestHtml).not.toContain("Re-download everything");
  expect(guestHtml).not.toContain("Server");

  const signedInHtml = renderToStaticMarkup(
    createElement(AccountSettings, {
      status: { db: true, auth: true, authed: true, guest: false, login: "alice", allowed: "alice", canvas: { configured: false, expiresAt: null } },
    }),
  );
  expect(signedInHtml).toContain("Sync now");
  expect(signedInHtml).toContain("Re-download everything");
  expect(signedInHtml).toContain("Server");
  expect(signedInHtml).toContain("Connected");
});
