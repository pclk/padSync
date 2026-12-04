// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { CARD_NEW_PER_DAY_KEY, startCardsPerDayBridge, writeSetting } from "@/lib/settings";

// PS-005: the native app hears the daily new-card limit, so the iPhone's reminders count with it.

afterEach(() => {
  delete (window as { webkit?: unknown }).webkit;
  localStorage.clear();
});

it("tells the app the limit at start and whenever it changes", () => {
  const postMessage = vi.fn();
  (window as { webkit?: unknown }).webkit = { messageHandlers: { padsync: { postMessage } } };
  const stop = startCardsPerDayBridge();
  expect(postMessage).toHaveBeenLastCalledWith({ type: "cardsNewPerDay", value: 20 });
  writeSetting(CARD_NEW_PER_DAY_KEY, 5);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "cardsNewPerDay", value: 5 });
  writeSetting(CARD_NEW_PER_DAY_KEY, 0);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "cardsNewPerDay", value: 0 });
  // An invalid value counts as the default; an unrelated setting sends nothing new.
  writeSetting(CARD_NEW_PER_DAY_KEY, 9999);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "cardsNewPerDay", value: 20 });
  const calls = postMessage.mock.calls.length;
  writeSetting("padsync.somethingElse", true);
  expect(postMessage.mock.calls.length).toBe(calls);
  stop();
});

it("does nothing outside the app", () => {
  expect(() => startCardsPerDayBridge()()).not.toThrow();
});
