// @vitest-environment jsdom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIN_HOLD_MS, useVoice } from "@/components/chat/useVoice";

// FT-009: hold-to-talk capture with a fake microphone — permission denied then granted, a tap too
// short to send, a real recording, and the microphone taken away mid-recording.

class FakeTrack extends EventTarget {
  stopped = false;
  stop() { this.stopped = true; }
  end() { this.dispatchEvent(new Event("ended")); }
}
class FakeRecorder {
  static isTypeSupported = (t: string) => t === "audio/webm;codecs=opus";
  state = "inactive";
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_s: unknown, o: { mimeType?: string }) { this.mimeType = o.mimeType ?? ""; }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["opus bytes"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

let track: FakeTrack;
let permission: "denied" | "granted" | "none";
const errors: string[] = [];
const sent: Blob[] = [];
// The hook's controls, handed out of the component for the test to drive.
const handle: { voice?: ReturnType<typeof useVoice> } = {};
let root: Root;
let host: HTMLDivElement;

function Probe({ onVoice }: { onVoice: (v: ReturnType<typeof useVoice>) => void }) {
  const v = useVoice({ onAudio: (a) => sent.push(a), onError: (m) => errors.push(m) });
  useEffect(() => onVoice(v));
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  errors.length = 0;
  sent.length = 0;
  permission = "granted";
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        if (permission === "denied") throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        if (permission === "none") throw Object.assign(new Error("none"), { name: "NotFoundError" });
        track = new FakeTrack();
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(Probe, { onVoice: (v) => { handle.voice = v; } })));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const hold = async (ms: number) => {
  await act(async () => { await handle.voice!.start(); });
  vi.setSystemTime(Date.now() + ms);
  act(() => handle.voice!.finish());
};

describe("voice capture", () => {
  it("says the microphone is blocked, then records once it's allowed", async () => {
    permission = "denied";
    await act(async () => { await handle.voice!.start(); });
    expect(errors).toEqual(["Microphone access is blocked. Allow it for this site in the browser's settings."]);
    expect(handle.voice!.state).toBe("idle");
    permission = "granted";
    await hold(1200);
    expect(sent).toHaveLength(1);
    expect(sent[0].size).toBeGreaterThan(0);
    expect(sent[0].type).toBe("audio/webm;codecs=opus");
    expect(track.stopped).toBe(true);
  });

  it("says when there's no microphone", async () => {
    permission = "none";
    await act(async () => { await handle.voice!.start(); });
    expect(errors).toEqual(["No microphone was found."]);
  });

  it("sends nothing for a tap shorter than the hold", async () => {
    await hold(MIN_HOLD_MS - 100);
    expect(sent).toHaveLength(0);
    expect(errors[0]).toMatch(/Hold to talk/);
    expect(handle.voice!.state).toBe("idle");
    expect(track.stopped).toBe(true);
  });

  it("stops cleanly when the microphone is taken away mid-recording, sending nothing", async () => {
    await act(async () => { await handle.voice!.start(); });
    expect(handle.voice!.state).toBe("recording");
    vi.setSystemTime(Date.now() + 2000);
    act(() => track.end());
    expect(handle.voice!.state).toBe("idle");
    expect(track.stopped).toBe(true);
    expect(sent).toHaveLength(0);
    expect(errors[0]).toMatch(/microphone stopped/);
    // The release that follows does nothing more; a new hold records again.
    act(() => handle.voice!.finish());
    expect(errors).toHaveLength(1);
    await hold(900);
    expect(sent).toHaveLength(1);
  });
});
