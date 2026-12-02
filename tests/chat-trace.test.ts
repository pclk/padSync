import { describe, expect, it } from "vitest";
import { alignedMarks, formatMs, latencyReport, noteServerTime, clientClock, timeline, voicePipeline } from "@/lib/chat-trace";
import type { Turn } from "@/lib/chat-types";
import { parseServerTiming } from "@/lib/voice";

describe("latency trace", () => {
  // Device clock 500 ms behind the server, bridge 200 ms ahead.
  const trace = {
    "client.pressed": 1_000,
    "client.sent": 1_040,
    "client.clock_offset": 500,
    "server.received": 1_620,
    "server.created": 1_650,
    "server.claimed": 3_000,
    "bridge.claimed": 3_230,
    "bridge.clock_offset": -200,
    "bridge.agent_spawn": 3_260,
    "bridge.agent_first_event": 3_760,
    "bridge.first_text": 5_260,
    "bridge.agent_exit": 9_260,
    "bridge.final_sent": 9_270,
    "server.finished": 9_150,
    "bridge.updates": 6,
  };
  const mine = { "client.response": 1_200, "client.first_output_seen": 5_600, "client.done_seen": 9_400 };

  it("puts every stamp on the server's clock", () => {
    const at = alignedMarks(trace, mine);
    expect(at["client.pressed"]).toBe(1_500);
    expect(at["bridge.claimed"]).toBe(3_030);
    expect(at["bridge.updates"]).toBeUndefined();
  });

  it("measures each stage between machines", () => {
    const { stages, firstWords, total } = timeline(trace, mine);
    const ms = Object.fromEntries(stages.map((s) => [s.label, s.ms]));
    expect(ms["Prepare on this device (context, attachments)"]).toBe(40);
    expect(ms["Request to padSync"]).toBe(80);
    expect(ms["Wait for the bridge's next poll"]).toBe(1_350);
    expect(ms["Job reaches the Mac"]).toBe(30);
    expect(ms["Agent starts up"]).toBe(500);
    expect(ms["Agent thinks (to its first words)"]).toBe(1_500);
    expect(ms["Final update to padSync"]).toBe(80);
    expect(ms["Device sees the reply (includes its poll)"]).toBe(750);
    expect(ms["Transcribe the voice message"]).toBeUndefined();
    expect(firstWords).toBe(4_600);
    expect(total).toBe(8_400);
  });

  it("keeps the round trip with the least delay as the clock estimate", () => {
    noteServerTime(10_500, 10_000, 10_400);
    noteServerTime(20_000, 19_000, 19_100);
    noteServerTime(21_000, 19_500, 20_500);
    expect(clientClock()).toMatchObject({ offset: 950, rtt: 100 });
  });

  it("formats durations", () => {
    expect(formatMs(87.4)).toBe("87 ms");
    expect(formatMs(1234)).toBe("1.23 s");
    expect(formatMs(45_600)).toBe("45.6 s");
  });
});

describe("latency report", () => {
  it("summarises every turn's stages for pasting", async () => {
    const { latencyReport } = await import("@/lib/chat-trace");
    const base = {
      context: null, agent: "codex" as const, options: { model: "gpt-6.2-sol", effort: "medium", webSearch: true },
      outputOffset: 0, error: null, createdAt: "", updatedAt: "", finishedAt: null, resultFiles: [],
    };
    const turns = [
      { ...base, jobId: "j1", turn: 1, question: "check my work", output: "Looks right", status: "done" as const,
        attachments: [{ path: "voice-message.webm", mime: "audio/webm", size: 40_000 }],
        trace: { "server.created": 1_000, "server.claimed": 2_500, "bridge.claimed": 2_520, "bridge.agent_spawn": 2_600, "bridge.first_text": 6_000, "bridge.agent_exit": 9_000, "bridge.final_sent": 9_010, "server.finished": 9_100, "client.recording_ms": 4_200 } },
      { ...base, jobId: "j2", turn: 2, question: "old", output: "x", status: "done" as const, attachments: [] },
    ];
    const md = latencyReport({ id: "t1", title: "Maths" }, turns, { device: "test", pollMs: { active: 1500, idle: 15000 }, bridgePollMs: 3000, now: new Date(0) });
    expect(md).toContain('Chat: "Maths" (t1), 2 turns, 1 with timings');
    expect(md).toContain("| Wait for the bridge's next poll | 1 | 1.50 s | 1.50 s |");
    expect(md).toContain("codex · gpt-6.2-sol · effort medium · web search");
    expect(md).toContain("voice message, 30 KB, 4.20 s recorded");
    expect(md).toContain("## Turn 2: done");
    expect(md).toContain("No timings");
    expect(md).toContain('"jobId": "j1"');
  });

  describe("spoken dialogue", () => {
    // Device and bridge on the server's clock, to keep the sums readable.
    const spoken = {
      "client.speech_end": 0,
      "client.pressed": 0,
      "client.recorded": 950,
      "client.sent": 1_000,
      "bridge.transcribe_start": 1_700,
      "bridge.stt_wait_ms": 100,
      "bridge.stt_compute_ms": 380,
      "bridge.transcribed": 2_200,
      "bridge.transcript_sent": 2_300,
      "bridge.agent_spawn": 2_310,
      "bridge.first_text": 4_300,
    };
    const device = {
      "client.first_output_seen": 4_600,
      "client.tts_first_sentence": 4_900,
      "client.tts_requested": 4_900,
      "client.tts_fetched": 5_400,
      "client.tts_wait_ms": 50,
      "client.tts_synth_ms": 350,
      "client.tts_decoded": 5_420,
      "client.audio_start": 5_440,
      "client.audio_end": 12_000,
      "client.tts_stall_ms": 120,
      "client.llm_stall_ms": 900,
      "client.sentences_count": 4,
    };

    it("cuts the wait for the AI's voice into steps that add up", () => {
      const v = voicePipeline(spoken, device)!;
      const ms = Object.fromEntries(v.steps.map((s) => [s.label, s.ms]));
      expect(v.total).toBe(5_440);
      expect(v.steps.reduce((a, s) => a + s.ms, 0)).toBe(5_440);
      expect(ms["Quiet that ends your turn (silence detection)"]).toBe(950);
      expect(ms["To the Mac (prepare, upload, queue, claim)"]).toBe(750);
      expect(ms["Speech to text: waiting for the speech worker"]).toBe(100);
      expect(ms["Speech to text: Whisper"]).toBe(400);
      expect(ms["Model starts and thinks (to its first words)"]).toBe(2_000);
      expect(ms["Model finishes the first sentence; it reaches the device"]).toBe(600);
      expect(ms["Voice: Kokoro makes the first sentence"]).toBe(350);
      expect(ms["Voice: request and transfer"]).toBe(100);
      expect(ms["Voice: decode and start playing"]).toBe(40);
      expect(v).toMatchObject({ llmStall: 900, ttsStall: 120, sentences: 4, spoken: 6_560 });
    });

    it("shows the dialogue stages, ignores counts as times, and skips turns without the voice", () => {
      const { stages, firstAudio } = timeline(spoken, device);
      const ms = Object.fromEntries(stages.map((s) => [s.label, s.ms]));
      expect(ms["Finish the recording (dialogue: the quiet that ends it)"]).toBe(950);
      expect(ms["Prepare on this device (context, attachments)"]).toBe(50);
      expect(ms["Mac's voice for it (wait, synthesis, transfer)"]).toBe(500);
      expect(firstAudio).toBe(5_440);
      expect(alignedMarks({}, device)["client.sentences_count"]).toBeUndefined();
      expect(voicePipeline({ "client.pressed": 0, "client.sent": 40 }, { "client.done_seen": 9_000 })).toBeNull();
    });

    it("reports the spoken steps across turns", () => {
      const turn = { turn: 1, jobId: "j1", status: "done", trace: { ...spoken, ...device }, options: {}, attachments: [], question: "why?", output: "Because.", resultFiles: [], agent: "claude" } as unknown as Turn;
      const md = latencyReport({ id: "t", title: "Dialogue" }, [turn], { device: "Mac", pollMs: { active: 500, idle: 5000 }, bridgePollMs: 1000, now: new Date(0) });
      expect(md).toContain("## Spoken dialogue: from when you stop talking to the AI's voice");
      expect(md).toContain("the AI's voice starts after: median 5.44 s");
      expect(md).toContain("| Model starts and thinks (to its first words) | llm | 1 | 2.00 s | 2.00 s | 37% |");
    });

    it("reads the Mac's Server-Timing", () => {
      expect(parseServerTiming("wait;dur=3, synth;dur=240.5")).toEqual({ wait: 3, synth: 240.5 });
      expect(parseServerTiming(null)).toEqual({});
    });
  });
});
