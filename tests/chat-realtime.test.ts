import { describe, expect, it, vi } from "vitest";
import { createPollScheduler, pollDelay } from "@/lib/chat-ui";

// The open chat is woken by the sync room's chat hints as soon as a turn changes; polling remains as
// a backup. (The hints themselves: tests/worker-api-chat.test.ts.)

describe("polling with realtime", () => {
  it("slows to a backup while live", () => {
    expect(pollDelay("thread", true, true)).toBe(3000);
    expect(pollDelay("thread", false, true)).toBe(30_000);
    expect(pollDelay("thread", true)).toBe(600);
  });

  it("a refresh during a request runs again as soon as it ends", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const request = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    const poll = createPollScheduler(request, () => 30_000, () => true);
    poll.refresh();
    poll.refresh(); // a live notification while the first request is in flight
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(request).toHaveBeenCalledTimes(2);
    poll.stop();
    vi.useRealTimers();
  });
});

describe("Thought for N s", () => {
  it("runs from the agent starting to its answer beginning, on the bridge's clock", async () => {
    const { thoughtSeconds } = await import("@/components/chat/Message");
    expect(thoughtSeconds({ "bridge.agent_spawn": 1000, "bridge.answer_start": 7400 })).toBe(6);
    expect(thoughtSeconds({ "bridge.agent_spawn": 1000, "bridge.answer_start": 1200 })).toBe(1);
    expect(thoughtSeconds({ "bridge.agent_spawn": 1000 })).toBeNull();
    expect(thoughtSeconds(undefined)).toBeNull();
  });
});
