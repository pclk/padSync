// Data only. SwiftUI owns the windows and decisions. The browser owns editor-local
// preferences, latency samples and the existing revision job collector.
import { readSetting, writeSetting } from "./settings";
import { LASSO_ACTIONS, LASSO_KEY, normalizeLasso } from "./lasso-settings";
import { GESTURES, GESTURES_KEY, GESTURE_TUNING_KEY, TUNING_RANGES, actionsFor, normalizeGestures, normalizeTuning } from "./touch-gestures";
import { lagStats } from "./lags";
import { normalizeSyncConfig } from "./sync-policy";
import { forecastUsage } from "./usage-forecast";

const read = (key: string) => readSetting(key, {}, (value): value is object => !!value && typeof value === "object");
export async function runTool(id: string, op?: string, note?: string) {
  const input = note ? JSON.parse(note) : undefined;
  switch (op) {
    case "#gestures": {
      const bindings = normalizeGestures(input ?? read(GESTURES_KEY));
      const tuning = normalizeTuning(input ?? read(GESTURE_TUNING_KEY));
      if (input) {
        writeSetting(GESTURES_KEY, bindings);
        writeSetting(GESTURE_TUNING_KEY, tuning);
      }
      return {
        values: { ...bindings, ...tuning },
        gestures: GESTURES.map(g => ({ ...g, actions: actionsFor(g.kind) })),
        ranges: Object.entries(TUNING_RANGES).map(([key, range]) => ({ key, ...range })),
      };
    }
    case "#lasso": {
      const values = normalizeLasso(input ?? read(LASSO_KEY), false);
      if (input) writeSetting(LASSO_KEY, values);
      return { values, actions: LASSO_ACTIONS };
    }
    case "#performance":
      return {
        resources: forecastUsage(normalizeSyncConfig(input ?? {})).resources,
        samples: (["ink", "follow", "save", "edit"] as const).map(id => ({ id, ...lagStats(id) })),
      };
    case "revise": {
      const { syncOnce } = await import("./sync");
      const { liveCards } = await import("./cards");
      await syncOnce();
      const requests = (await liveCards(id)).filter(c => c.data.status === "pending" && c.data.feedback && !c.data.drafting);
      if (!requests.length || requests.length !== Object.keys(input).length || requests.some(c => input[c.id] !== c.hlc))
        throw new Error("The requests changed or haven’t finished syncing. Refresh Cards and retry.");
      return (await import("./concept-cards")).startConceptCards(id, "week", "revise");
    }
    default: throw new Error("Unknown Mac tool");
  }
}
