import { describe, expect, it } from "vitest";
import { forecastUsage, savesPerHour } from "@/lib/usage-forecast";
import { DEFAULT_SYNC_CONFIG, SYNC_CHOICES, SYNC_PRESETS, presetOf, type SyncConfig } from "@/lib/sync-policy";

// Settings → Performance forecasts the share of the $5 Workers plan one person uses.

const preset = (name: keyof typeof SYNC_PRESETS): SyncConfig => ({ ...DEFAULT_SYNC_CONFIG, ...SYNC_PRESETS[name].config });

describe("usage forecast", () => {
  it("costs more as the presets get faster, and every preset fits one person well inside the plan", () => {
    const [saver, balanced, fast] = (["saver", "balanced", "fast"] as const).map((p) => forecastUsage(preset(p)).limit.share);
    expect(saver).toBeLessThan(balanced);
    expect(balanced).toBeLessThan(fast);
    expect(fast).toBeLessThan(0.5);
  });

  it("is limited by the sync room's requests, which live strokes and follow drive", () => {
    const f = forecastUsage(preset("fast"));
    expect(f.limit.key).toBe("doRequests");
    const off = forecastUsage({ ...preset("fast"), liveInkMs: 0, followMs: 0 });
    expect(off.limit.share).toBeLessThan(f.limit.share);
    expect(off.byFeature.find((b) => b.label === "Live strokes")!.doRequests).toBe(0);
  });

  it("batches strokes into fewer saves with a longer save delay", () => {
    expect(savesPerHour({ debounceMs: 2000, editSyncMs: 2000, followMs: 0 }).pushes).toBeLessThan(savesPerHour({ debounceMs: 50, editSyncMs: 0, followMs: 0 }).pushes);
  });
});

describe("choices", () => {
  it("offers every preset's values among the choices, so a preset never shows as Custom", () => {
    for (const p of Object.values(SYNC_PRESETS)) {
      for (const [k, v] of Object.entries(p.config)) {
        const choice = SYNC_CHOICES[k as keyof typeof SYNC_CHOICES];
        if (choice) expect(choice.options.map(([n]) => n), k).toContain(v);
      }
    }
    expect(presetOf(preset("balanced"))).toBe("balanced");
  });
});
