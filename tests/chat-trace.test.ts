import { describe, expect, it } from "vitest";
import { alignedMarks, causalOffset, formatMs, latencyReport, noteServerTime, clientClock, timeline, voicePipeline } from "@/lib/chat-trace";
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
    expect(ms["Wait for the Mac to ask for it (realtime wake, else its poll)"]).toBe(1_350);
    expect(ms["Job reaches the Mac"]).toBe(30);
    expect(ms["Agent starts up"]).toBe(500);
    expect(ms["Agent thinks (to its first words)"]).toBe(1_500);
    expect(ms["Final update to padSync"]).toBe(80);
    expect(ms["Device sees the finished reply"]).toBe(750);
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
    expect(md).toContain("| Wait for the Mac to ask for it (realtime wake, else its poll) | 1 | 1.50 s | 1.50 s |");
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
      expect(ms["Prepare on the device (context, voice file)"]).toBe(50);
      expect(ms["Up to padSync and picked up by the Mac"]).toBe(700);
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

    it("splits the model's time into its CLI starting and its thinking", () => {
      const v = voicePipeline({ ...spoken, "bridge.agent_first_event": 3_300 }, device)!;
      const ms = Object.fromEntries(v.steps.map((s) => [s.short, s.ms]));
      expect(ms["CLI start"]).toBe(1_000);
      expect(ms["thinking"]).toBe(1_000);
      expect(ms["model"]).toBeUndefined();
    });

    it("reads the Mac's Server-Timing", () => {
      expect(parseServerTiming("wait;dur=3, synth;dur=240.5")).toEqual({ wait: 3, synth: 240.5 });
      expect(parseServerTiming(null)).toEqual({});
    });
  });
});

describe("clock alignment from a real dialogue turn", () => {
  // Turn 4 of a report whose single claim round trip (259 ms) put the bridge's clock 100 ms off:
  // the final update came out at -25 ms and the first sentence 592 ms before the words it is from.
  const trace = {
    "client.response": 1796277554173, "client.pressed": 1796277552489, "client.speech_end": 1796277552489, "client.recorded": 1796277553213,
    "client.sent": 1796277554108, "client.clock_offset": 9.5, "client.clock_rtt": 29, "server.received": 1796277554146, "server.created": 1796277554159,
    "server.claimed": 1796277554354, "bridge.claim_sent": 1796277554170, "bridge.claimed": 1796277554429, "bridge.claim_rtt": 259, "bridge.clock_offset": 100.5,
    "bridge.transcribe_start": 1796277554429, "bridge.transcribed": 1796277555325, "bridge.transcript_sent": 1796277555402, "bridge.agent_spawn": 1796277555404,
    "bridge.agent_first_event": 1796277558002, "bridge.first_text": 1796277565851, "server.first_output": 1796277565992, "bridge.agent_exit": 1796277566482,
    "bridge.final_sent": 1796277566482, "server.finished": 1796277566557,
  };
  const device = {
    "client.response": 1796277554173, "client.first_output_seen": 1796277566609, "client.done_seen": 1796277566609, "client.tts_first_sentence": 1796277566017,
    "client.tts_requested": 1796277566017, "client.tts_fetched": 1796277566801, "client.tts_decoded": 1796277566810, "client.audio_start": 1796277566820,
    "client.audio_end": 1796277583474,
  };

  it("narrows each clock so no stage runs backwards", () => {
    expect(causalOffset(100.5, trace, [["bridge.final_sent", "server.finished"]], [["server.claimed", "bridge.claimed"]])).toBe(75);
    const { stages } = timeline(trace, device);
    for (const s of stages) expect(s.ms, s.label).toBeGreaterThanOrEqual(0);
    expect(voicePipeline(trace, device)!.steps.every((s) => s.ms >= 0)).toBe(true);
  });

  it("keeps a measurement the stamps contradict", () => {
    expect(causalOffset(10, { a: 0, s: 5, b: 100 }, [["a", "s"]], [["s", "b"]])).toBe(5);
    expect(causalOffset(10, { a: 100, s: 5, b: 0 }, [["a", "s"]], [["s", "b"]])).toBe(10);
  });

  it("marks what runs beside the wait and after it, and leaves cancelled turns out of the summary", () => {
    const base = { options: { dialogue: true, effort: "medium" }, attachments: [], question: "q", output: "a", resultFiles: [], agent: "antigravity", context: null };
    const turns = [
      { ...base, turn: 1, jobId: "a", status: "done", trace: { ...trace, ...device } },
      { ...base, turn: 2, jobId: "b", status: "cancelled", output: "", trace: { "client.pressed": 0, "client.sent": 900, "server.received": 910, "server.created": 915 } },
    ] as unknown as Turn[];
    const md = latencyReport({ id: "t", title: "T" }, turns, { device: "Mac", pollMs: { active: 3000, idle: 30000 }, bridgePollMs: 3000, now: new Date(0) });
    expect(md).toContain("1 finished turns (1 cancelled or failed left out)");
    expect(md).toMatch(/\| Response back to the device \| 1 \| [^|]+ \| [^|]+ \| beside \|/);
    expect(md).toMatch(/\| Speak the reply \| 1 \| [^|]+ \| [^|]+ \| after \|/);
    expect(md).toMatch(/\| Agent writes the reply \| 1 \| [^|]+ \| [^|]+ \| beside \|/);
    expect(md).toContain("effort low (dialogue)");
    expect(md).toContain("CLI start 2.60 s, thinking 7.85 s");
  });
});

describe("an agent started while the voice is transcribed", () => {
  // All on the server's clock. The CLI starts at 1 000, the words are back at 1 900 and go to it at
  // 1 905, the transcript reaches padSync at 1 980 beside it; a cue is said at 4 000.
  const trace = {
    "client.speech_end": 0, "client.pressed": 0, "client.recorded": 700, "client.sent": 750,
    "server.received": 760, "server.created": 770, "server.claimed": 800, "bridge.claimed": 820,
    "bridge.transcribe_start": 830, "bridge.agent_spawn": 1_000, "bridge.transcribed": 1_900,
    "bridge.prompt_sent": 1_905, "bridge.transcript_sent": 1_980, "bridge.agent_first_event": 1_950,
    "bridge.first_text": 2_700, "bridge.agent_exit": 3_500, "bridge.final_sent": 3_510, "server.finished": 3_520,
  };
  const device = { "client.cue_start": 2_500, "client.tts_first_sentence": 3_000, "client.tts_requested": 3_000, "client.tts_fetched": 3_200, "client.audio_start": 3_220, "client.done_seen": 3_560 };

  it("puts the start-up and the transcript beside the wait, and nothing runs backwards", async () => {
    const { agentOrder, alignedMarks } = await import("@/lib/chat-trace");
    expect(agentOrder(alignedMarks(trace, {}))).toBe("early");
    const { stages, firstSound } = timeline(trace, device);
    for (const s of stages) expect(s.ms, s.label).toBeGreaterThanOrEqual(0);
    const by = Object.fromEntries(stages.map((s) => [s.label, s]));
    expect(by["Agent starts up (beside the transcription)"]).toMatchObject({ ms: 905, note: "beside" });
    expect(by["Send the transcript (beside the agent)"]).toMatchObject({ ms: 80, note: "beside" });
    expect(by["Agent takes its prompt (started already)"]).toMatchObject({ ms: 50, onPath: true });
    expect(by["Agent starts up"]).toBeUndefined();
    expect(firstSound).toBe(2_500);
  });

  it("cuts the voice steps the same way, and counts the cue", () => {
    const v = voicePipeline(trace, device)!;
    const ms = Object.fromEntries(v.steps.map((s) => [s.short, s.ms]));
    expect(ms["transcript"]).toBeUndefined();
    expect(ms["prompt"]).toBe(50);
    expect(ms["thinking"]).toBe(750);
    expect(v.steps.reduce((a, s) => a + s.ms, 0)).toBe(v.total);
    expect(v.cue).toBe(2_500);
  });
});
