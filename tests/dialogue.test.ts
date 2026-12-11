import { describe, expect, it, vi } from "vitest";

// Dialogue mode's pure parts (src/lib/dialogue.ts): hearing an utterance, speaking a reply, and
// reading the synced rows.

vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "mac" }));
vi.mock("@/lib/store", () => ({ putEntities: vi.fn() }));
const { Vad, VAD_DEFAULTS, THINK_CUE_AFTER_HEARD_MS, THINK_CUE_AFTER_SPEECH_MS, captionProgress, cueLine, isCue, thinkCueAt, defaultDialogueAudio, dialogueFrame, dialogueOn, freshestDialogueStatus, latestDialogueStatus, nextSentences, speakable, wordStarts } = await import("@/lib/dialogue");

/** Feeds `ms` of one level, a frame every 20 ms; returns the events. */
function feed(vad: InstanceType<typeof Vad>, level: number, ms: number, t0: { t: number }) {
  const out = [];
  for (let i = 0; i < ms; i += 20) {
    t0.t += 20;
    const e = vad.push(level, t0.t);
    if (e) out.push(e);
  }
  return out;
}

describe("Vad", () => {
  it("hears an utterance and ends it after a pause", () => {
    const vad = new Vad();
    const t = { t: 0 };
    expect(feed(vad, 0.004, 1000, t)).toEqual([]);
    expect(feed(vad, 0.1, 1500, t)).toEqual([{ type: "start" }]);
    const end = feed(vad, 0.004, 1200, t);
    expect(end).toHaveLength(1);
    expect(end[0]).toMatchObject({ type: "end", keep: true });
    // The speech stopped at the last loud moment; the hang after it isn't speech.
    const e = end[0] as { lastSpeech: number };
    expect(t.t - e.lastSpeech).toBeGreaterThanOrEqual(VAD_DEFAULTS.hangMs);
    expect(e.lastSpeech).toBeLessThanOrEqual(2500);
    expect(e.lastSpeech).toBeGreaterThan(2400);
  });

  it("drops a short sound, and keeps talking through a short pause", () => {
    const vad = new Vad();
    const t = { t: 0 };
    feed(vad, 0.004, 500, t);
    expect(feed(vad, 0.1, 200, t)).toEqual([{ type: "start" }]);
    expect(feed(vad, 0.004, 1000, t)[0]).toMatchObject({ type: "end", keep: false });
    feed(vad, 0.1, 600, t);
    expect(feed(vad, 0.004, VAD_DEFAULTS.hangMs - 100, t)).toEqual([]);
    expect(vad.speaking).toBe(true);
  });

  it("learns a noisy room's level", () => {
    const vad = new Vad();
    const t = { t: 0 };
    expect(feed(vad, 0.03, 3000, t).slice(0, 1)).toEqual([{ type: "start" }]);
    vad.reset();
    // The steady noise raised the floor: the same level no longer starts an utterance.
    const quiet = new Vad();
    const t2 = { t: 0 };
    for (let i = 0; i < 400; i++) quiet.push(0.011, (t2.t += 20));
    expect(feed(quiet, 0.03, 500, t2)).toEqual([]);
  });
});

describe("speakable", () => {
  it("reads Markdown and LaTeX as speech", () => {
    expect(speakable("## Idea\n- **Reflexive**: $\\forall x \\in A, xRx$.\n- [Symmetric]{.red} means $xRy \\Rightarrow yRx$.")).toBe(
      "Idea\nReflexive: for all x in A, xRx.\nSymmetric means xRy implies yRx.",
    );
    expect(speakable("Run ```py\nprint(1)\n``` then see [docs](https://x.test).")).toBe("Run (code is in the chat) then see docs.");
  });
});

describe("nextSentences", () => {
  it("hands out whole sentences as a reply streams, and the rest when it's done", () => {
    let r = nextSentences("Good start. You said reflex", 0, false);
    expect(r.sentences).toEqual(["Good start."]);
    r = nextSentences("Good start. You said reflexive twice. Why", r.offset, false);
    expect(r.sentences).toEqual(["You said reflexive twice."]);
    r = nextSentences("Good start. You said reflexive twice. Why?", r.offset, false);
    expect(r.sentences).toEqual([]);
    r = nextSentences("Good start. You said reflexive twice. Why?", r.offset, true);
    expect(r.sentences).toEqual(["Why?"]);
  });

  it("waits on a number that might go on, and splits on line breaks", () => {
    expect(nextSentences("It is 3.", 0, false).sentences).toEqual([]);
    expect(nextSentences("First line\nSecond", 0, false).sentences).toEqual(["First line"]);
  });

  it("ends the first piece at a clause once it is long enough, so the voice starts sooner", () => {
    expect(nextSentences("That's a really good question, so tell me", 0, false).sentences).toEqual(["That's a really good question,"]);
    // Too short for a clause of its own: the whole sentence.
    expect(nextSentences("Yes, and why is that? Because", 0, false).sentences).toEqual(["Yes, and why is that?"]);
    // Only the first piece: later ones are whole sentences.
    const first = nextSentences("That's a really good question, so tell me why. And then, how about", 0, false);
    expect(first.sentences).toEqual(["That's a really good question,", "so tell me why."]);
    expect(nextSentences("That's a really good question, so tell me why. And then, how about it?", first.offset, true).sentences).toEqual(["And then, how about it?"]);
  });

  it("cuts a reply the same however much of it has arrived (the Mac voices it ahead of the device)", () => {
    const replies = [
      "That's a really good question, so tell me why you think the relation is reflexive. Take your time.",
      "Right. Now look at the definition on the page: every element relates to itself; does yours?",
      "Hmm, I think you're close — but the order matters here.\nTry it with two elements.",
    ];
    for (const reply of replies) {
      const whole = nextSentences(reply, 0, true).sentences;
      for (let step = 1; step <= 9; step += 4) {
        const got: string[] = [];
        let offset = 0;
        for (let n = step; n < reply.length + step; n += step) {
          const done = n >= reply.length;
          const r = nextSentences(reply.slice(0, n), offset, done);
          got.push(...r.sentences);
          offset = r.offset;
        }
        expect(got).toEqual(whole);
      }
    }
  });
});

describe("rows and defaults", () => {
  const row = (id: string, data: object, notebookId = "nb") => ({ id, kind: "presence" as const, notebookId, parentId: "", data, hlc: "", deleted: 0 as const, dirty: 0 as const });

  it("reads whether dialogue is on, and the freshest status", () => {
    const now = 1_000_000;
    const rows = [
      row("dialogue-on-nb", { on: true }),
      row("dialogue-status-mac", { phase: "speaking", caption: "Why?", at: now - 1000 }),
      row("dialogue-status-ipad", { phase: "listening", caption: "", at: now - 5000 }),
      row("dialogue-status-old", { phase: "thinking", caption: "", at: now - 10 * 60_000 }),
    ];
    expect(dialogueOn(rows, "nb")).toBe(true);
    expect(dialogueOn(rows, "other")).toBe(false);
    expect(latestDialogueStatus(rows, "nb", now)?.caption).toBe("Why?");
  });

  it("listens and speaks on the Mac by default, not on the iPad", () => {
    expect(defaultDialogueAudio("desktop")).toEqual({ mic: true, speaker: true });
    expect(defaultDialogueAudio("ipad")).toEqual({ mic: false, speaker: false });
  });
});

describe("the bridge's dialogue turns", () => {
  it("keeps the option, and asks for short spoken replies that make me explain", async () => {
    const { buildBundlePrompt, cleanOptions, DIALOGUE_GUIDE } = await import("../bridge/lib");
    expect(cleanOptions("claude", { dialogue: true, allowEdits: false }).dialogue).toBe(true);
    expect(cleanOptions("claude", { dialogue: "yes" as unknown as boolean }).dialogue).toBeUndefined();
    const files = [{ path: "notebook.md", mime: "text/markdown" as const, text: "# Page" }];
    const spoken = buildBundlePrompt("why reflexive", { dir: "/tmp/job", files, out: undefined }, "claude", { dialogue: true });
    expect(spoken).toContain(DIALOGUE_GUIDE);
    // Explains one step when a prerequisite is missing, and never praises generically.
    expect(DIALOGUE_GUIDE).not.toMatch(/Don't explain the concept/);
    expect(DIALOGUE_GUIDE).toMatch(/explain one clear step grounded in the page, then immediately hand the floor back/);
    expect(DIALOGUE_GUIDE).toMatch(/Never give generic praise/);
    expect(spoken).toMatch(/What I just said:\nwhy reflexive$/);
    expect(spoken).not.toMatch(/Format with Markdown/);
    expect(buildBundlePrompt("why", { dir: "/tmp/job", files, out: undefined }, "claude")).toMatch(/Format with Markdown/);
  });
});

describe("the vocabulary hint for Whisper", () => {
  it("lists the page's headings and its distinctive words, most frequent first, within the limit", async () => {
    const { vocabularyHint } = await import("../bridge/lib");
    const md = "# CS1231S Week 5\n## 1. Equivalence relations [4 marks]\nA relation is reflexive. Reflexive and symmetric relations; the preimage of a bijection. $\\forall x$ between.\n```\nignoredcode\n```";
    const hint = vocabularyHint([{ path: "notebook.md", mime: "text/markdown", text: md }]);
    expect(hint.startsWith("CS1231S Week 5, Equivalence relations, relation")).toBe(true);
    expect(hint).toContain("preimage");
    expect(hint).not.toMatch(/ignoredcode|between|forall/);
    expect(vocabularyHint([{ path: "notebook.md", mime: "text/markdown", text: md }], 30).length).toBeLessThanOrEqual(30);
    expect(vocabularyHint([])).toBe("");
  });
});

describe("karaoke subtitles", () => {
  it("times each word by its length, with pauses after commas and full stops", () => {
    const w = wordStarts("Yes, that works. Now  try three.");
    expect(w.map((x) => x.word)).toEqual(["Yes,", "that", "works.", "Now", "try", "three."]);
    expect(w[0].at).toBe(0);
    for (let i = 1; i < w.length; i++) expect(w[i].at).toBeGreaterThan(w[i - 1].at);
    // "Yes," weighs 3 letters + 2 + a comma's 4; "that" 4 + 2; "works." 5 + 2 + a full stop's 7; 53 in all.
    expect(w[1].at).toBeCloseTo(9 / 53);
    expect(w[3].at).toBeCloseTo(29 / 53);
    expect(wordStarts("")).toEqual([]);
  });

  it("follows the voice from its start to its end", () => {
    const voice = { startAt: 1_000, durationMs: 2_000 };
    expect(captionProgress(voice, 500)).toBe(0);
    expect(captionProgress(voice, 2_000)).toBe(0.5);
    expect(captionProgress(voice, 9_000)).toBe(1);
  });

  const status = (at: number, phase = "speaking", device = "mac") =>
    ({ deviceKind: "dialogue" as const, device, phase: phase as "speaking", caption: `said at ${at}`, at });

  it("shows a frame until the synced row catches up with it", () => {
    const now = 10_000;
    expect(freshestDialogueStatus(status(1_000), status(2_000), now)?.at).toBe(2_000);
    expect(freshestDialogueStatus(status(2_000), status(2_000), now)?.at).toBe(2_000);
    expect(freshestDialogueStatus(status(3_000), status(2_000), now)?.at).toBe(3_000);
    expect(freshestDialogueStatus(null, status(2_000), now)?.at).toBe(2_000);
    // A device that stopped shows nothing, unless another one is still in the dialogue.
    expect(freshestDialogueStatus(status(1_000), status(2_000, "off"), now)).toBeNull();
    expect(freshestDialogueStatus(status(1_000, "speaking", "ipad"), status(2_000, "off"), now)?.device).toBe("ipad");
    // An old frame (its device went away) gives way to the rows.
    expect(freshestDialogueStatus(null, status(1_000), 1_000 + 3 * 60_000)).toBeNull();
  });

  it("reads a frame for this notebook only", () => {
    const frame = { t: "dialogue", notebookId: "nb", ...status(5), voice: { startAt: 1, durationMs: 2 } };
    expect(dialogueFrame(frame, "nb")).toEqual({ ...status(5), voice: { startAt: 1, durationMs: 2 } });
    expect(dialogueFrame(frame, "other")).toBeNull();
    expect(dialogueFrame({ t: "view", notebookId: "nb" }, "nb")).toBeNull();
  });
});

describe("spoken cues", () => {
  it("says it's thinking only once your words are back and the reply is slow", () => {
    expect(thinkCueAt(1_000, undefined)).toBeNull();
    // Words back quickly: a while after you stopped talking.
    expect(thinkCueAt(1_000, 2_000)).toBe(1_000 + THINK_CUE_AFTER_SPEECH_MS);
    // Words back late: still a moment for the reply after them.
    expect(thinkCueAt(1_000, 4_000)).toBe(4_000 + THINK_CUE_AFTER_HEARD_MS);
  });

  it("varies the words, and knows the bridge's cues", () => {
    expect(cueLine("think", 0)).not.toBe(cueLine("think", 1));
    expect(cueLine("search", 7)).toMatch(/search|look/i);
    for (const c of ["search", "look", "consult", "work"]) expect(isCue(c)).toBe(true);
    expect(isCue("constructor")).toBe(false);
  });
});
