import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceKind } from "@/lib/db";

describe("notebook device detection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("distinguishes an iPad requesting the desktop site from a Mac", () => {
    const mac = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel" };
    vi.stubGlobal("navigator", { ...mac, maxTouchPoints: 5 });
    expect(deviceKind()).toBe("ipad");
    vi.stubGlobal("navigator", { ...mac, maxTouchPoints: 0 });
    expect(deviceKind()).toBe("desktop");
  });

  it("recognises an explicit iPad user agent", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)", platform: "iPad", maxTouchPoints: 5 });
    expect(deviceKind()).toBe("ipad");
  });
});
