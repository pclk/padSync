import { deviceKind } from "./db";
import { inMacApp } from "./mac-app";

/** This browser in plain words, such as "Chrome on Mac" (L-496). Its ID is for diagnostics. */
export function deviceName(): string {
  if (inMacApp()) return "Mac app";
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const first = (names: [RegExp, string][]) => names.find(([pattern]) => pattern.test(agent))?.[1];
  // Edge also calls itself Chrome, and both call themselves Safari.
  const browser = first([[/\bEdg/, "Edge"], [/Firefox|FxiOS/, "Firefox"], [/Chrome|CriOS/, "Chrome"], [/Safari/, "Safari"]]);
  const kind = deviceKind();
  const device = kind === "ipad" ? "iPad" : kind === "phone" ? "iPhone"
    : first([[/Android/, "Android"], [/CrOS/, "Chromebook"], [/Windows/, "Windows"], [/Mac/, "Mac"], [/Linux/, "Linux"]]);
  return [browser ?? "Browser", device].filter(Boolean).join(" on ");
}
