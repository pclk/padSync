import { useLiveQuery } from "dexie-react-hooks";
import { useCallback, useEffect, useRef, useState } from "react";
import { db, deviceId, deviceKind } from "@/lib/db";
import {
  DIALOGUE_AUDIO_KEY,
  DIALOGUE_STATUS_PREFIX,
  Vad,
  defaultDialogueAudio,
  dialogueControl,
  isDialogueAudio,
  nextSentences,
  pressDialogue,
  publishDialogueStatus,
  dialoguePartsOf,
  speakable,
  allCueLines,
  cueLine,
  isCue,
  mentionsHandwriting,
  thinkCueAt,
  type CaptionVoice,
  type Cue,
  type DialogueAudio,
  type DialoguePhase,
  type DialogueStatusData,
} from "@/lib/dialogue";
import { addTrace } from "@/lib/chat-api";
import { markLocal } from "@/lib/chat-trace";
import { serverNow } from "@/lib/sync-socket";
import type { Turn } from "@/lib/chat-types";
import { useSetting } from "@/lib/settings";
import { VoiceStream, waitCues, warmSpeech, type SentenceTiming } from "@/lib/voice";
import type { Entity } from "@/lib/types";

// Dialogue mode's engine (src/lib/dialogue.ts), in the chat of each device on the notebook.
// - With this device's mic on: it listens, cuts what you say into utterances, sends each as a
//   voice message (the bridge transcribes it and answers in plain speech), then speaks the reply a
//   sentence at a time as it streams, and listens again. It doesn't listen while the reply is
//   coming or being spoken, so it never answers itself. While the reply is slow to come it says
//   so, in clips recorded when dialogue starts: "Hmm, let me think", or what the agent is doing
//   ("Let me search the web for that", which the bridge tells it: bridge/cues.ts).
// - With only the speaker on: it speaks the sentences another device's engine publishes.
// Every device publishes what it's doing, for the mic circle and the subtitles.

const DONE = ["done", "error", "cancelled"];

/**
 * Whether a spoken turn carries a picture of the page's handwriting (docs/developer/09-chat-and-voice.md,
 * "Live voice"). The words go as text every turn; a picture costs upload and model time, and the
 * warm worker keeps the last one in its conversation, so one is sent only when it says something
 * new: the first turn on a section in this dialogue, ink that changed since the last picture (the
 * section's stroke and text revision, src/lib/ask-bundle.ts gatherSections), or words that point at
 * the writing ("look at what I wrote") when they are known on this device (a typed turn).
 */
export type InkReason = "first-turn" | "ink-changed" | "handwriting" | "unchanged";
export class InkGate {
  private sent = new Map<string, string>();

  decide(sectionId: string, inkRev: string, said = ""): { attach: boolean; reason: InkReason } {
    const last = this.sent.get(sectionId);
    if (last === undefined) return { attach: true, reason: "first-turn" };
    if (last !== inkRev) return { attach: true, reason: "ink-changed" };
    if (said && mentionsHandwriting(said)) return { attach: true, reason: "handwriting" };
    return { attach: false, reason: "unchanged" };
  }

  /** The picture of `inkRev` went with a turn. */
  markSent(sectionId: string, inkRev: string) {
    this.sent.set(sectionId, inkRev);
  }

  /** That turn failed: the next one sends a picture again. */
  forget(sectionId: string) {
    this.sent.delete(sectionId);
  }

  /** A new dialogue: every section's next turn is a first turn. */
  reset() {
    this.sent.clear();
  }
}

/** A sentence waiting to be said: the turn it answers (for the latency trace) and when it was known. */
interface Line {
  text: string;
  jobId?: string;
  at: number;
  /** A spoken cue, not the reply: a clip kept for the whole conversation. */
  cue?: boolean;
}

/** The turn waiting for its reply, for the cues: when you stopped talking, when your words were heard, what was said. */
interface Waiting {
  speechEnd: number;
  jobId?: string;
  heardAt?: number;
  said: Set<Cue>;
  /** Some of the reply has been queued: no more cues. */
  replying: boolean;
  timer?: ReturnType<typeof setTimeout>;
  poll?: AbortController;
}

/** Adds stamps to a turn's latency trace (src/lib/chat-trace.ts); the first of each name counts. */
function stamp(jobId: string, marks: Record<string, number | undefined>) {
  const fresh: Record<string, number> = {};
  for (const [k, v] of Object.entries(marks)) if (v !== undefined && Number.isFinite(v) && markLocal(jobId, k, Math.round(v))) fresh[k] = Math.round(v);
  if (Object.keys(fresh).length) void addTrace(jobId, fresh).catch(() => {});
}
/** How long a sentence takes to say, for a speaker on another device (≈ 165 words a minute). */
const sayMs = (s: string) => 600 + s.split(/\s+/).length * 360;

const canListen = () =>
  typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof AudioContext !== "undefined";
const canSpeak = () => typeof window !== "undefined" && "speechSynthesis" in window;

let voice: SpeechSynthesisVoice | null | undefined;
/** A natural English voice if the system has one (macOS's Premium/Enhanced ones), else the default. */
function pickVoice() {
  if (voice !== undefined) return voice;
  const all = speechSynthesis.getVoices().filter((v) => /^en[-_]/i.test(v.lang));
  if (!all.length) return null; // not loaded yet: try again next time
  voice = all.find((v) => /premium/i.test(v.name)) ?? all.find((v) => /enhanced/i.test(v.name)) ?? all.find((v) => v.default) ?? all[0];
  return voice;
}

export function useDialogue(p: {
  notebookId: string;
  turns: Turn[];
  /** Sends a recorded utterance as a dialogue turn of the open chat; `ink` decides whether a picture of the handwriting goes too. */
  sendVoice(audio: Blob, marks: Record<string, number>, ink: InkGate): Promise<void>;
  /** You started talking: get the turn's context ready meanwhile, so sending doesn't wait for it. */
  onSpeechStart?(ink: InkGate): void;
  onError(message: string): void;
}) {
  const kind = deviceKind();
  const [audio, setAudio] = useSetting<DialogueAudio>(DIALOGUE_AUDIO_KEY, defaultDialogueAudio(kind), isDialogueAudio);
  const rows = useLiveQuery(() => db.entities.where("kind").equals("presence").toArray(), [], [] as Entity[]);
  const control = dialogueControl(rows, p.notebookId);
  const on = control?.on === true;
  // Pictures of the handwriting already sent in this dialogue (InkGate): a new dialogue starts afresh.
  const ink = useRef(new InkGate());
  useEffect(() => {
    if (on) ink.current.reset();
  }, [on]);
  const listens = on && audio.mic && canListen();
  const [phase, setPhaseState] = useState<DialoguePhase>("off");
  const [caption, setCaptionText] = useState("");
  /** When the caption is said, for karaoke subtitles: "pending" while its voice is on the way. */
  const [captionVoice, setCaptionVoice] = useState<CaptionVoice | "pending" | null>(null);
  const setCaption = useCallback((text: string, voice: CaptionVoice | "pending" | null = null) => {
    setCaptionText(text);
    setCaptionVoice(voice);
  }, []);
  /** A caption's voice began on this device `startedAt` (Date.now() time) and lasts `durationMs`. */
  const voiced = useCallback((startedAt: number, durationMs: number) => {
    setCaptionVoice({ startAt: serverNow() + (startedAt - Date.now()), durationMs });
  }, []);
  const phaseRef = useRef<DialoguePhase>("off");
  /** The phase; a new phase clears the caption unless it is speaking (which sets its own). */
  const setPhase = useCallback((ph: DialoguePhase) => {
    if (ph !== phaseRef.current && ph !== "speaking") setCaption("");
    phaseRef.current = ph;
    setPhaseState(ph);
  }, [setCaption]);
  const latest = useRef(p);
  useEffect(() => {
    latest.current = p;
  });

  // --- speaking --------------------------------------------------------------------------------
  const queue = useRef<Line[]>([]);
  /** The turn whose reply is awaited, for its cues; null when none is. */
  const waiting = useRef<Waiting | null>(null);
  /**
   * The reply being said, for its trace: when its last sentence ended, and the time lost between
   * sentences, waiting for the Mac's voice (`tts`) or for the reply to get that far (`llm`).
   */
  const said = useRef<{ jobId: string; count: number; lastEnd: number; ttsStall: number; llmStall: number } | null>(null);
  const talking = useRef(false);
  /** The reply has been handed out in full (the turn finished). */
  const replyDone = useRef(true);
  const remoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakerRef = useRef(audio.speaker);
  useEffect(() => {
    speakerRef.current = audio.speaker;
  }, [audio.speaker]);
  /** The Mac's voice (src/lib/voice.ts), one output for the whole conversation. */
  const voice = useRef<VoiceStream | null>(null);
  const voiceStream = () => (voice.current ??= new VoiceStream());
  useEffect(() => () => voice.current?.close(), []);
  /** Queues sentences to say, fetching the Mac's voice for each at once so they play back to back. */
  const enqueue = useCallback((sentences: string[], jobId?: string) => {
    const at = Date.now();
    queue.current.push(...sentences.map((text) => ({ text, jobId, at })));
    if (speakerRef.current) for (const s of sentences) void voiceStream().prefetch(s);
  }, []);

  /** A sentence of a reply began to play here: the first one's journey, or a gap before a later one. */
  const started = useCallback((line: Line, t: SentenceTiming) => {
    const jobId = line.jobId;
    if (!jobId || t.started === undefined) return;
    const s = said.current;
    if (s?.jobId !== jobId) {
      said.current = { jobId, count: 1, lastEnd: 0, ttsStall: 0, llmStall: 0 };
      return stamp(jobId, {
        "client.tts_first_sentence": line.at,
        "client.tts_requested": t.requested,
        "client.tts_fetched": t.fetched,
        "client.tts_decoded": t.decoded,
        "client.audio_start": t.started,
        "client.tts_wait_ms": t.waitMs,
        "client.tts_synth_ms": t.synthMs,
        "client.tts_early_count": t.early ? 1 : 0,
      });
    }
    s.count++;
    if (!s.lastEnd) return;
    // Silence after the last sentence: the reply hadn't got this far yet, then its voice wasn't ready.
    s.llmStall += Math.max(0, line.at - s.lastEnd);
    s.ttsStall += Math.max(0, t.started - Math.max(s.lastEnd, line.at));
  }, []);

  /** A cue began: something was said (the latency report's "first sound"); the first counts. */
  const stampCue = useCallback((at: number) => {
    const jobId = waiting.current?.jobId;
    if (jobId) stamp(jobId, { "client.cue_start": at });
  }, []);

  /** The browser's speech, the fallback voice: one sentence, then `finish`; `onStart` when it begins. */
  const browserSay = useCallback((s: string, finish: () => void, onStart?: () => void) => {
    if (!canSpeak()) return finish();
    const u = new SpeechSynthesisUtterance(s);
    u.onstart = () => onStart?.();
    const v = pickVoice();
    if (v) u.voice = v;
    u.rate = 1.05;
    // Speech that never reports its end (no voice, a browser quirk) mustn't keep the mic shut.
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(watchdog);
      finish();
    };
    const watchdog = setTimeout(end, 2 * sayMs(s) + 3000);
    u.onend = end;
    u.onerror = (e) => {
      if (e.error === "not-allowed") latest.current.onError("Click anywhere on this page once so it may speak, then try again.");
      end();
    };
    speechSynthesis.speak(u);
  }, []);

  const speakNext = useCallback(function speakNext() {
    if (talking.current) return;
    const line = queue.current.shift();
    if (!line) {
      // A cue said, the reply still to come.
      if (!replyDone.current && phaseRef.current === "speaking") setPhase("thinking");
      // Nothing left to say and the reply is complete: your turn.
      if (replyDone.current && (phaseRef.current === "speaking" || phaseRef.current === "thinking")) {
        const s = said.current;
        if (s?.lastEnd) stamp(s.jobId, { "client.audio_end": s.lastEnd, "client.tts_stall_ms": s.ttsStall, "client.llm_stall_ms": s.llmStall, "client.sentences_count": s.count });
        said.current = null;
        setCaption("");
        setPhase("listening");
      }
      return;
    }
    const s = line.text;
    talking.current = true;
    setPhase("speaking");
    // Shown at once, unlit; each word lights up as it is said once the voice starts.
    setCaption(s, speakerRef.current ? "pending" : null);
    const finish = () => {
      talking.current = false;
      if (said.current && said.current.jobId === line.jobId) said.current.lastEnd = Date.now();
      speakNext();
    };
    if (speakerRef.current) {
      // The Mac's voice; the browser's own when the Mac can't speak (no bridge, speech off).
      void voiceStream()
        .play(s, (t) => {
          voiced(t.started!, t.durationMs ?? sayMs(s));
          if (line.cue) stampCue(t.started!);
          else started(line, t);
        })
        .then((said) => (said || !talking.current ? finish() : browserSay(s, finish, () => voiced(Date.now(), sayMs(s)))));
    } else {
      // Another device speaks it (from our caption); wait about as long as that takes.
      remoteTimer.current = setTimeout(finish, sayMs(s));
    }
  }, [setPhase, setCaption, voiced, browserSay, started, stampCue]);

  // --- cues while the reply is slow ---------------------------------------------------------------
  const cuesSaid = useRef(0);
  /** Stops the cues for the turn waiting (its reply began, it ended, or it was cut off). */
  const stopCues = useCallback(() => {
    const w = waiting.current;
    if (!w) return;
    clearTimeout(w.timer);
    w.poll?.abort();
    waiting.current = null;
  }, []);
  /** Says a cue now, once a turn and only while nothing of the reply is ready to say. */
  const sayCue = useCallback((cue: Cue) => {
    const w = waiting.current;
    if (!w || w.replying || w.said.has(cue) || queue.current.length) return;
    // The thinking cue is redundant once a cue said what's going on.
    if (cue === "think" && w.said.size) return;
    w.said.add(cue);
    queue.current.push({ text: cueLine(cue, cuesSaid.current++), jobId: w.jobId, at: Date.now(), cue: true });
    speakNext();
  }, [speakNext]);

  const hush = useCallback(() => {
    stopCues();
    queue.current = [];
    said.current = null;
    talking.current = false;
    if (remoteTimer.current) clearTimeout(remoteTimer.current);
    voice.current?.cancel();
    if (canSpeak()) speechSynthesis.cancel();
  }, [stopCues]);

  // --- the reply to what was just said ----------------------------------------------------------
  /** Replies to turns after this one are ours to speak; null when not waiting for one. */
  const awaitAfter = useRef<number | null>(null);
  /** How much of the reply's speakable text has been handed out, and that text then. */
  const spoken = useRef({ text: "", offset: 0 });
  useEffect(() => {
    const after = awaitAfter.current;
    if (after === null || !listens) return;
    const turn = p.turns.filter((t) => t.turn > after).sort((a, b) => a.turn - b.turn)[0];
    if (!turn) return;
    const parts = dialoguePartsOf(turn.output, turn.options.dialogueVisual);
    const done = DONE.includes(turn.status) || parts.reference !== null;
    const w = waiting.current;
    if (turn.status === "error") {
      stopCues();
      awaitAfter.current = null;
      replyDone.current = true;
      enqueue(["Sorry, that didn't work. " + (turn.error ?? "")]);
      return speakNext();
    }
    if (w && !w.jobId) {
      // Ask the Mac what the agent gets busy with, until the turn ends.
      w.jobId = turn.jobId;
      const poll = (w.poll = new AbortController());
      void (async () => {
        for (let seen = 0; !poll.signal.aborted; ) {
          const r = await waitCues(turn.jobId, seen, poll.signal).catch(() => null);
          if (!r || poll.signal.aborted) return;
          seen += r.cues.length;
          for (const c of r.cues) if (isCue(c)) sayCue(c);
          if (r.done) return;
        }
      })();
    }
    if (phaseRef.current === "thinking" && turn.question && !turn.output) setCaption(`You: ${turn.question}`);
    if (w && turn.question && w.heardAt === undefined) {
      // Your words are back: if the reply stays silent a while longer, say it's coming.
      w.heardAt = Date.now();
      const at = thinkCueAt(w.speechEnd, w.heardAt);
      if (at !== null) w.timer = setTimeout(() => sayCue("think"), Math.max(0, at - Date.now()));
    }
    const text = speakable(parts.spoken);
    // The answer started over (what came before a tool moved to the thinking): it is new text, said from its start.
    if (!text.startsWith(spoken.current.text.slice(0, spoken.current.offset))) spoken.current = { text: "", offset: 0 };
    const { sentences, offset } = nextSentences(text, spoken.current.offset, done);
    spoken.current = { text, offset };
    if (sentences.length && w) {
      w.replying = true;
      clearTimeout(w.timer);
    }
    enqueue(sentences, turn.jobId);
    if (done) {
      stopCues();
      awaitAfter.current = null;
      replyDone.current = true;
    }
    if (sentences.length || done) speakNext();
  }, [p.turns, listens, speakNext, enqueue, setCaption, sayCue, stopCues]);

  // --- listening -------------------------------------------------------------------------------
  useEffect(() => {
    if (!listens) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let recorder: MediaRecorder | null = null;
    const vad = new Vad();
    const resume = () => void ctx?.resume();
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (error) {
        const name = (error as Error).name;
        latest.current.onError(name === "NotAllowedError" ? "Dialogue needs the microphone: allow it for this site in the browser's settings." : `Dialogue could not open the microphone: ${(error as Error).message}`);
        return;
      }
      if (stopped) return stream.getTracks().forEach((t) => t.stop());
      ctx = new AudioContext();
      // Turned on from another device: the browser may hold audio until this page is touched.
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
        if (ctx.state === "suspended") {
          latest.current.onError("Click anywhere on this page once to let dialogue use the microphone.");
          window.addEventListener("pointerdown", resume, { once: true });
        }
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      setPhase("listening");
      warmSpeech();
      // The cues, recorded now in the Mac's voice so each plays the moment it's needed.
      if (speakerRef.current) for (const line of allCueLines()) voiceStream().keep(line);
      timer = setInterval(() => {
        // Not while the reply is coming or being said.
        if (phaseRef.current !== "listening" && phaseRef.current !== "hearing") return vad.reset();
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const x of buf) sum += x * x;
        const e = vad.push(Math.sqrt(sum / buf.length), performance.now());
        if (e?.type === "start") {
          warmSpeech();
          latest.current.onSpeechStart?.(ink.current);
          const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"].find((f) => MediaRecorder.isTypeSupported(f));
          const r = new MediaRecorder(stream!, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
          const chunks: Blob[] = [];
          const startedAt = Date.now();
          r.ondataavailable = (ev) => ev.data.size && chunks.push(ev.data);
          r.onstop = () => {
            const keep = (r as MediaRecorder & { keep?: boolean }).keep;
            if (!keep || stopped) return;
            const blob = new Blob(chunks, { type: r.mimeType || mimeType || "audio/webm" });
            const endedAt = Date.now();
            // You stopped talking here; the quiet after it (the VAD's hang) is part of the wait.
            const speechEnd = (r as MediaRecorder & { speechEnd?: number }).speechEnd ?? endedAt;
            awaitAfter.current = Math.max(0, ...latest.current.turns.map((t) => t.turn));
            spoken.current = { text: "", offset: 0 };
            stopCues();
            waiting.current = { speechEnd, said: new Set(), replying: false };
            replyDone.current = false;
            setPhase("thinking");
            setCaption("");
            latest.current
              .sendVoice(blob, { "client.pressed": speechEnd, "client.speech_end": speechEnd, "client.recorded": endedAt, "client.recording_ms": endedAt - startedAt }, ink.current)
              .catch((error) => {
                latest.current.onError((error as Error).message);
                awaitAfter.current = null;
                replyDone.current = true;
                setPhase("listening");
              });
          };
          r.start();
          recorder = r;
          setPhase("hearing");
        } else if (e?.type === "end" && recorder) {
          (recorder as MediaRecorder & { keep?: boolean }).keep = e.keep;
          (recorder as MediaRecorder & { speechEnd?: number }).speechEnd = Date.now() - (performance.now() - e.lastSpeech);
          recorder.stop();
          recorder = null;
          if (!e.keep) setPhase("listening");
        }
      }, 30);
    })();
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (recorder?.state === "recording") recorder.stop();
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close();
      window.removeEventListener("pointerdown", resume);
      awaitAfter.current = null;
      hush();
      setPhase("off");
      setCaption("");
    };
  }, [listens, setPhase, setCaption, hush, stopCues]);

  // Someone cut the AI off (the circle, or the button here): stop talking and listen.
  const interrupt = control?.interrupt ?? 0;
  const seenInterrupt = useRef(interrupt);
  useEffect(() => {
    if (interrupt === seenInterrupt.current) return;
    seenInterrupt.current = interrupt;
    if (!listens) return;
    awaitAfter.current = null;
    replyDone.current = true;
    hush();
    setPhase("listening");
  }, [interrupt, listens, hush, setPhase]);

  // --- a speaker for another device's engine ---------------------------------------------------
  const lastHeard = useRef(0);
  useEffect(() => {
    if (!on || listens || !audio.speaker) return;
    const theirs = rows
      .filter((r) => r.id.startsWith(DIALOGUE_STATUS_PREFIX) && r.notebookId === p.notebookId && !r.deleted)
      .map((r) => r.data as DialogueStatusData)
      .filter((d) => d.device !== deviceId() && d.phase === "speaking" && d.caption && d.at > lastHeard.current)
      .sort((a, b) => a.at - b.at);
    for (const d of theirs) {
      lastHeard.current = d.at;
      const s = d.caption;
      void voiceStream().prefetch(s);
      // In order, each after the last; the browser's voice when the Mac's can't say it.
      remoteChain.current = remoteChain.current.then(
        () => voiceStream().play(s).then((said) => (said ? undefined : new Promise<void>((done) => browserSay(s, done)))),
      );
    }
  }, [rows, on, listens, audio.speaker, p.notebookId, browserSay]);
  const remoteChain = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (on && audio.speaker)
      return () => {
        voice.current?.cancel();
        remoteChain.current = Promise.resolve();
        if (canSpeak()) speechSynthesis.cancel();
      };
  }, [on, audio.speaker]);

  // --- telling the other devices -----------------------------------------------------------------
  useEffect(() => {
    void publishDialogueStatus(p.notebookId, listens ? phase : "off", listens ? caption : "", listens ? captionVoice : null);
  }, [p.notebookId, listens, phase, caption, captionVoice]);

  return {
    on,
    phase: listens ? phase : on ? "listening" : ("off" as DialoguePhase),
    caption,
    listens,
    audio,
    setAudio,
    supported: canListen(),
    press: () => void pressDialogue(p.notebookId, on, listens ? phase : "listening"),
  };
}
