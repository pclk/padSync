import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as api from "@/lib/chat-api";
import { downloadFile } from "@/lib/download";
import type {
  CatalogAccount,
  ChatAgent,
  ChatOptions,
  DisabledModels,
  ThreadPatch,
  ThreadSummary,
  Turn,
} from "@/lib/chat-types";
import {
  CHAT_IDLE_AFTER_MS,
  createPollScheduler,
  describeModel,
  exportMarkdown,
  fallbackCatalog,
  flushDrafts,
  groupThreads,
  newChatSettings,
  pollDelay,
  readDraft,
  readStored,
  reusableThread,
  toolsOf,
  writeDraft,
  writeDraftNow,
  writeStored,
  type ModelChoice,
  type ThreadFilter,
} from "@/lib/chat-ui";
import { priceFor, type Price } from "@/lib/chat-cost";
import { MAX_BUNDLE_BYTES } from "@/lib/context";
import { clientClock, localMarks, markLocal, noteServerTime } from "@/lib/chat-trace";
import { onRoomFrame, roomSocketOpen } from "@/lib/sync-socket";
import { finishedReplies, keepAwake, notifyMac } from "@/lib/mac-app";
import { voiceFile } from "./useVoice";
import { useLiveQuery } from "dexie-react-hooks";
import { deviceKind } from "@/lib/db";
import { CHAT_PING_EVENT, FOCUS_REFRESH_MS, adoptedTurn, latestChatPing, publishChatFocus, type ChatPingDetail } from "@/lib/chat-handoff";
import type { ThreadListProps } from "./ThreadList";
import type { ContextHandle } from "./ContextPicker";
import { noteTurn } from "@/lib/study";
import { courseEvidenceFile, isEvidenceRequest } from "@/lib/evidence-check";
import type { BundleFile } from "@/lib/context";
import { enqueueAsk, isOffline, newRequestId } from "@/lib/offline-ask";
import { RESUME_EVENT, type ResumeDetail } from "@/lib/study-session";

/**
 * Latency trace: when this device first had words, and the finished reply, of the turns it sent,
 * by a poll or a realtime delta, whichever came first.
 */
function noteSeen(turns: Turn[], seenAt: number) {
  const report = (jobId: string, trace: Record<string, number>) => void api.addTrace(jobId, trace).catch(() => {});
  for (const t of turns) {
    if (localMarks(t.jobId)["client.response"] === undefined) continue;
    if (t.output && markLocal(t.jobId, "client.first_output_seen", seenAt)) report(t.jobId, { "client.first_output_seen": seenAt });
    if (["done", "error", "cancelled"].includes(t.status) && markLocal(t.jobId, "client.done_seen", seenAt)) report(t.jobId, { "client.done_seen": seenAt });
  }
}

/** A question on its way: gathering its context, then sending it (with its size). */
export interface Outgoing {
  /** The chat it was asked in; null for a new chat. */
  threadId: string | null;
  question: string;
  stage: "context" | "sending";
  since: number;
  files: number;
  bytes?: number;
}

export function useChat(p: { initialThread?: string; notebookId: string; visible: boolean }) {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [id, setId] = useState(p.initialThread ?? "");
  const [turns, setTurns] = useState<Turn[]>([]);
  // The question being sent, shown at once (performance plan 2.1) until the server's turn replaces it.
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null);
  const [thread, setThread] = useState<ThreadSummary | null>(null);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ThreadFilter>("notebook");
  const [collapsed, setCollapsedState] = useState(() =>
    readStored("padsync.chat.sidebarCollapsed", false),
  );
  const setCollapsed = (v: boolean) => {
    setCollapsedState(v);
    writeStored("padsync.chat.sidebarCollapsed", v);
  };
  // Model and tools for the next new chat: whatever was picked last.
  const [defaults, setDefaults] = useState<{ agent: ChatAgent; options: ChatOptions }>(() =>
    readStored("padsync.chat.defaults", { agent: "claude", options: {} }),
  );
  // The model new chats start on, synced to every device (worker/src/api/account.ts); the local copy
  // shows it instantly while the server's is fetched.
  const [defaultModel, setDefaultModelState] = useState<ModelChoice | null>(() =>
    readStored("padsync.chat.defaultModel", null),
  );
  const [disabledModels, setDisabledModels] = useState<DisabledModels>(() =>
    readStored("padsync.chat.disabledModels", {}),
  );
  /** A model picked before the first message of a new chat: used for that chat only. */
  const [pendingSettings, setPendingSettings] = useState<{ agent: ChatAgent; options: ChatOptions } | null>(null);
  /** When the synced preferences last loaded; 0 until they have. */
  const prefsAt = useRef(0);
  const [catalog, setCatalog] = useState<CatalogAccount[] | null>(null);
  const catalogAt = useRef(0);
  const [prices, setPrices] = useState<Record<string, Price> | null>(null);
  const [loadedId, setLoadedId] = useState("");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState(() => readDraft(p.initialThread ?? ""));
  // The draft as typed now, which a send that took a while compares with what it sent.
  const draftNow = useRef(draft);
  useEffect(() => {
    draftNow.current = draft;
  }, [draft]);
  const [busy, setBusy] = useState(false);
  const [seen, setSeen] = useState<Record<string, string>>(() =>
    readStored("padsync.chat.seen", {}),
  );
  const [pending, setPending] = useState<ThreadSummary | null>(null);
  const [bridge, setBridge] = useState<string | null>(null);
  const [tabVisible, setTabVisible] = useState(true);
  /** Keep polling and listening: the tab shows, or the Mac app keeps its hidden window working
   *  (lib/mac-app.ts). Telling the iPad this chat is on screen still waits for tabVisible. */
  const [awake, setAwake] = useState(true);
  /** The sync socket is open, so the room's chat hints ({t: "chat"}) arrive and polling slows. */
  const realtime = () => roomSocketOpen();
  const turnsRef = useRef(turns);
  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);
  const requests = useRef(new Set<string>());
  const since = useRef<string | undefined>(undefined);
  /** Where the next poll starts in the room's sequence (servers that send `rev`); else `since`. */
  const sinceRev = useRef<number | undefined>(undefined);
  const listPoll = useRef<ReturnType<typeof createPollScheduler> | null>(null);
  const detailPoll = useRef<ReturnType<typeof createPollScheduler> | null>(
    null,
  );
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selected = useRef(id);
  useEffect(() => {
    selected.current = id;
  }, [id]);
  // The pings this panel took per thread: the iPad app asked there, and its turns are recorded here.
  const pinged = useRef(new Map<string, { at: number }[]>());
  // A finished turn about one section goes to the study record once its conversation goes quiet
  // (lib/study.ts; only a course concept's section is recorded): one this device sent, or one the
  // iPad app sent and pinged this chat about, since the app keeps no record of its own.
  useEffect(() => {
    if (!id || !p.notebookId) return;
    for (const t of turns) {
      const one = t.context?.sectionIds.length === 1 ? t.context.sectionIds[0] : null;
      if (t.status !== "done" || !one) continue;
      if (localMarks(t.jobId)["client.response"] === undefined && !adoptedTurn(t, pinged.current.get(id) ?? [])) continue;
      noteTurn({ jobId: t.jobId, threadId: id, notebookId: p.notebookId, sectionId: one, question: t.question, output: t.output, at: Date.parse(t.finishedAt ?? t.updatedAt) || Date.now() });
    }
  }, [turns, id, p.notebookId]);
  // Turns the iPad app asked here, marked where they land (P-46): the iPad's note names this chat.
  const [fromIpad, setFromIpad] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const ids = turns.filter((t) => localMarks(t.jobId)["client.response"] === undefined && adoptedTurn(t, pinged.current.get(id) ?? [])).map((t) => t.jobId);
    setFromIpad((was) => (ids.length === was.size && ids.every((j) => was.has(j)) ? was : new Set(ids)));
  }, [turns, id]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  // When this chat last changed or was used; quiet for CHAT_IDLE_AFTER_MS, its polls slow down.
  const activeAt = useRef(0);
  useEffect(() => {
    activeAt.current = Date.now();
  }, []);
  const idle = () => Date.now() - activeAt.current > CHAT_IDLE_AFTER_MS;
  const select = (next: string) => {
    activeAt.current = Date.now();
    // The chat already open: its replies stay and are refreshed in place (nothing is cleared, so
    // nothing goes blank until the next poll), and its draft stays as typed.
    if (next === selected.current) {
      if (next) detailPoll.current?.refresh();
      return;
    }
    flushDrafts();
    writeDraftNow(id, draft);
    setDraft(readDraft(next));
    selected.current = next;
    turnsRef.current = [];
    setPendingSettings(null);
    setId(next);
    setTurns([]);
    setThread(threads.find((t) => t.id === next) ?? null);
    since.current = undefined;
    sinceRev.current = undefined;
  };
  // A resumed session's chat opens here (FT-021, lib/study-session.ts).
  const selectRef = useRef(select);
  useEffect(() => { selectRef.current = select; });
  useEffect(() => {
    const resumed = (e: Event) => { const t = (e as CustomEvent<ResumeDetail>).detail?.chatThreadId; if (t) selectRef.current(t); };
    window.addEventListener(RESUME_EVENT, resumed);
    return () => window.removeEventListener(RESUME_EVENT, resumed);
  }, []);
  const refresh = () => {
    activeAt.current = Date.now();
    listPoll.current?.refresh();
    detailPoll.current?.refresh();
  };
  /** Keeps this device's stamps with the turn too, so its latency report is complete anywhere. */
  const reportMarks = (jobId: string, trace: Record<string, number>) => void api.addTrace(jobId, trace).catch(() => {});
  // The iPad app sends its prompts to the chat a computer shows (src/lib/chat-handoff.ts): say
  // which one this is, and jump to a chat the iPad just asked in, so its reply shows here live.
  const desktop = deviceKind() === "desktop";
  useEffect(() => {
    if (!desktop || !p.visible || !tabVisible || !id || !p.notebookId) return;
    void publishChatFocus(p.notebookId, id);
    // The iPad sends to a focus up to 12 h old (ios/PadSync/Controls/Prompts.swift), but only says
    // "Sent to your Mac" while it's fresh (MacChat.swift), so it's republished often while it shows.
    const timer = setInterval(() => void publishChatFocus(p.notebookId, id), FOCUS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [desktop, p.visible, tabVisible, id, p.notebookId]);
  const ping = useLiveQuery(() => (desktop && p.notebookId ? latestChatPing(p.notebookId) : undefined), [desktop, p.notebookId]);
  // Pings from before this panel opened are history, not a new ask.
  const seenPing = useRef<number | null>(null);
  useEffect(() => {
    seenPing.current ??= Date.now() - 60_000;
    if (!ping || ping.data.at <= seenPing.current) return;
    seenPing.current = ping.data.at;
    const threadId = ping.data.chatThreadId;
    pinged.current.set(threadId, [...(pinged.current.get(threadId) ?? []), { at: ping.data.at }].slice(-20));
    if (threadId !== selected.current) select(threadId);
    else refresh();
    window.dispatchEvent(new CustomEvent<ChatPingDetail>(CHAT_PING_EVENT, { detail: { notebookId: ping.notebookId, threadId } }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ping]);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const change = () => {
      setTabVisible(document.visibilityState === "visible");
      setAwake(document.visibilityState === "visible" || keepAwake());
    };
    document.addEventListener("visibilitychange", change);
    change();
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    if (!p.visible || !tabVisible || Date.now() - catalogAt.current < 5 * 60_000) return;
    catalogAt.current = Date.now();
    api
      .getCatalog()
      .then((data) => setCatalog(data.accounts))
      .catch(() => {
        catalogAt.current = 0;
      });
  }, [p.visible, tabVisible]);
  useEffect(() => {
    if (!p.visible || !tabVisible) return;
    const load = () =>
      api
        .getPrefs()
        .then(({ prefs }) => {
          const next = (prefs["chat.defaultModel"] as ModelChoice | undefined) ?? null;
          const nextDisabled = (prefs["chat.disabledModels"] as DisabledModels | undefined) ?? {};
          prefsAt.current = Date.now();
          setDefaultModelState(next);
          writeStored("padsync.chat.defaultModel", next);
          setDisabledModels(nextDisabled);
          writeStored("padsync.chat.disabledModels", nextDisabled);
        })
        .catch(() => {});
    load();
    // Picks up a default changed on another device without a reload (showing the tab again does too).
    const timer = setInterval(load, 10 * 60_000);
    return () => clearInterval(timer);
  }, [p.visible, tabVisible]);
  useEffect(() => {
    if (!p.visible || prices) return;
    api
      .getPricing()
      .then((data) => setPrices(data.prices))
      .catch(() => {});
  }, [p.visible, prices]);
  useEffect(() => {
    const scheduler = createPollScheduler(
      async () => {
        try {
          const data = await api.listThreads({
            notebookId: filter === "notebook" ? p.notebookId : undefined,
            q: query,
            archived: filter === "archived",
          });
          setThreads((old) => {
            if (JSON.stringify(old) !== JSON.stringify(data.threads)) activeAt.current = Date.now();
            return data.threads;
          });
          setBridge(data.bridgeSeenAt);
          setNow(Date.now());
        } catch (e) {
          setError((e as Error).message);
        }
      },
      () => pollDelay("list", false, false, idle()),
      () => p.visible && awake,
    );
    listPoll.current = scheduler;
    scheduler.refresh();
    return () => scheduler.stop();
  }, [p.notebookId, p.visible, awake, query, filter]);
  useEffect(() => {
    if (!id) return;
    let live = true;
    const scheduler = createPollScheduler(
      async () => {
        if (requests.current.has(id)) return;
        requests.current.add(id);
        try {
          const sentAt = Date.now();
          const data = await api.getThread(id, {
            ...(sinceRev.current !== undefined ? { sinceRev: sinceRev.current } : { since: since.current }),
            from: api.pollCursor(turnsRef.current),
          });
          const seenAt = Date.now();
          if (data.serverTime) noteServerTime(data.serverTime, sentAt, seenAt);
          noteSeen(data.turns, seenAt);
          if (!live || selected.current !== id) return;
          if (data.turns.length) activeAt.current = Date.now();
          setThread(data.thread);
          setTurns((old) => api.mergeTurns(old, data.turns));
          setLoadedId(id);
          since.current = data.now;
          sinceRev.current = data.rev;
          setBridge(data.bridgeSeenAt);
          setNow(Date.now());
          setSeen((old) => {
            const next = { ...old, [id]: data.thread.updatedAt };
            writeStored("padsync.chat.seen", next);
            return next;
          });
          setError("");
        } catch (e) {
          if (live) setError((e as Error).message);
        } finally {
          requests.current.delete(id);
        }
      },
      () =>
        pollDelay(
          "thread",
          turnsRef.current.some((t) =>
            ["queued", "running", "uploading"].includes(t.status),
          ),
          realtime(),
          idle(),
        ),
      () => p.visible && awake,
    );
    detailPoll.current = scheduler;
    scheduler.refresh();
    return () => {
      live = false;
      scheduler.stop();
    };
  }, [id, p.visible, awake]);
  useEffect(() => {
    if (!id || !p.visible || !awake) return;
    // The room says when a thread changes, over the sync socket. While a reply streams the new text
    // comes with it; anything else, or a gap, is fetched.
    return onRoomFrame((f) => {
      if (f.t !== "chat" || f.threadId !== id) return;
      const delta = f.delta as api.TurnDelta | undefined;
      const next = delta ? api.applyTurnDelta(turnsRef.current, delta) : null;
      if (!next) return detailPoll.current?.refresh();
      noteSeen(next, Date.now());
      turnsRef.current = next;
      setTurns((old) => api.applyTurnDelta(old, delta!) ?? old);
    });
  }, [id, p.visible, awake]);
  // Inside the Mac app, a reply that finishes while nobody looks at the window is a notification
  // (lib/mac-app.ts). Only this chat's turns are watched: the one the Mac shows, which is also the
  // one the iPad's prompts reply in.
  const turnStatus = useRef(new Map<string, string>());
  useEffect(() => {
    turnStatus.current = new Map();
  }, [id]);
  useEffect(() => {
    for (const notice of finishedReplies(turnStatus.current, turns, thread?.title ?? "")) notifyMac(notice);
  }, [turns, thread?.title]);
  const run = (fn: () => Promise<unknown>) => {
    void fn()
      .then(refresh)
      .catch((e) => setError((e as Error).message));
  };
  const focusComposer = () =>
    setTimeout(
      () =>
        document
          .querySelector<HTMLTextAreaElement>("[data-chat-composer]")
          ?.focus(),
      0,
    );
  /** "New chat" goes to an untouched chat if there is one, else makes one. */
  const create = async () => {
    // A toolbar prompt can open the panel and send before its preference poll finishes; once it
    // has (the poll repeats every minute), the default is known without another round trip.
    const savedModel = pendingSettings
      ? null
      : prefsAt.current
        ? defaultModel
        : await api
            .getPrefs()
            .then(({ prefs }) => (prefs["chat.defaultModel"] as ModelChoice | undefined) ?? null)
            .catch(() => defaultModel);
    const start = pendingSettings ?? newChatSettings(defaults, savedModel);
    const options = { ...start.options, ...toolsOf(start.options) };
    setPendingSettings(null);
    let empty = reusableThread(threads, p.notebookId, {
      id,
      turns: turns.length,
    });
    if (empty) {
      // An untouched chat made earlier still starts on today's default, and its tools; one that
      // already does needs no update.
      const current = empty.options as Record<string, unknown>;
      const wanted = options as Record<string, unknown>;
      const same = empty.agent === start.agent && Object.keys({ ...current, ...wanted }).every((k) => JSON.stringify(current[k]) === JSON.stringify(wanted[k]));
      if (!same) empty = (await api.updateThread(empty.id, { agent: start.agent, options })).thread;
      if (empty.id !== id) select(empty.id);
      setThread(empty);
      focusComposer();
      return empty;
    }
    const data = await api.createThread({
      notebookId: p.notebookId,
      agent: start.agent,
      options,
    });
    setThreads((old) => [data.thread, ...old]);
    select(data.thread.id);
    setThread(data.thread);
    refresh();
    focusComposer();
    return data.thread;
  };
  const patch = (input: ThreadPatch) => {
    if (thread)
      run(async () => {
        const data = await api.updateThread(thread.id, input);
        // Switched to another chat meanwhile: this one's reply mustn't become the open chat,
        // or the next message would go to it.
        if (selected.current === data.thread.id) setThread(data.thread);
      });
  };
  const settings = thread
    ? { agent: thread.agent, options: thread.options }
    : (pendingSettings ?? newChatSettings(defaults, defaultModel));
  /**
   * Model, effort and tools apply to the open chat's next turns. They are also remembered on this
   * device for new chats, though a synced default model takes precedence over the model part.
   */
  const setSettings = (next: { agent: ChatAgent; options: ChatOptions }) => {
    setDefaults(next);
    writeStored("padsync.chat.defaults", next);
    if (!thread) return setPendingSettings(next);
    setThread({ ...thread, ...next });
    patch(next);
  };
  /** Saves (or with null, clears) the default model on the server, for every device. */
  const setDefaultModel = (next: ModelChoice | null) => {
    const before = defaultModel;
    setDefaultModelState(next);
    writeStored("padsync.chat.defaultModel", next);
    api.putPref("chat.defaultModel", next).catch((e: Error) => {
      setDefaultModelState(before);
      writeStored("padsync.chat.defaultModel", before);
      setError(`Could not save the default model: ${e.message}`);
    });
  };
  // Stable between renders (the composer re-renders this on every keystroke), so turns don't.
  const accounts = useMemo(() => (catalog?.length ? catalog : fallbackCatalog()), [catalog]);
  const modelLabel = useCallback((s: { agent: ChatAgent; options: ChatOptions }) => describeModel(accounts, s).label, [accounts]);
  /** API list price of the model a turn ran on; null until loaded or when unknown. */
  const priceOf = useCallback(
    (s: { agent: ChatAgent; options: ChatOptions }) => (prices ? priceFor(prices, s, describeModel(accounts, s).account?.defaultModel) : null),
    [prices, accounts],
  );
  const download = (t: ThreadSummary, messages: Turn[]) =>
    downloadFile("conversation.md", exportMarkdown(t, messages), "text/markdown");
  const rowAction = (kind: string, t: ThreadSummary, title?: string) =>
    run(async () => {
      if (kind === "export")
        return download(t, (await api.getThread(t.id)).turns);
      if (kind === "delete") {
        if (undoTimer.current) {
          clearTimeout(undoTimer.current);
          if (pending) await api.deleteThread(pending.id);
        }
        setPending(t);
        undoTimer.current = setTimeout(() => {
          run(async () => {
            await api.deleteThread(t.id);
            setPending(null);
            if (selected.current === t.id) select("");
          });
        }, 5000);
        return;
      }
      await api.updateThread(
        t.id,
        kind === "rename"
          ? { title }
          : kind.includes("pin")
            ? { pinned: kind === "pin" }
            : { archived: kind === "archive" },
      );
    });
  const send = async (
    text: string,
    context: Pick<ContextHandle, "prepare"> | null,
    files: File[],
    onProgress: Parameters<typeof api.uploadTurnInputs>[2],
    /** A recorded voice message: the Mac transcribes it into (the rest of) the question. */
    voice?: Blob,
    /** When the user pressed send (or let go of the mic), and other "client.*" stamps. */
    marks: Record<string, number> = { "client.pressed": Date.now() },
    /** Options for this turn only, over the chat's (dialogue mode's). */
    extra: Partial<ChatOptions> = {},
  ) => {
    setBusy(true);
    const startedAt = Date.now();
    setOutgoing({ threadId: thread?.id ?? null, question: text.trim() || (voice ? "Voice message" : ""), stage: "context", since: startedAt, files: files.length });
    try {
      const readBase64 = (blob: Blob, name: string) =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
          reader.onerror = () => reject(new Error(`Could not read ${name}`));
          reader.readAsDataURL(blob);
        });
      const inputs = await Promise.all(
        files.map(async (file, index) => ({
          path: `attachment-${index + 1}.${
            file.name
              .split(".")
              .pop()
              ?.replace(/[^a-zA-Z0-9]/g, "") || "bin"
          }`,
          mime: file.type,
          base64: await readBase64(file, file.name),
        })),
      );
      // Side by side: the context may still be gathering (dialogue starts it while you talk).
      const [audio, bundle, evidence] = await Promise.all([
        voice && readBase64(voice, "the recording").then((base64) => ({ ...voiceFile(voice.type), base64 })),
        context?.prepare(),
        // A check against course evidence (FT-028) brings the course's passages, lecturer's first.
        // Otherwise, during a study-session activity in this course, evidence for the question is found (FT-040).
        isEvidenceRequest(text) ? courseEvidenceFile(p.notebookId).catch(() => null) : autoEvidence(p.notebookId, text).catch(() => null),
      ]);
      // A voice message rides in the turn itself when it fits (one request fewer before the Mac
      // can start); a long one goes up in parts like any other attachment.
      const bundleSize = (bundle?.files ?? []).reduce((n, f) => n + (f.text ?? f.base64 ?? "").length, 0);
      const inline = !!audio && audio.base64.length <= 1_500_000 && bundleSize + audio.base64.length <= MAX_BUNDLE_BYTES;
      if (audio && !inline) inputs.push(audio);
      const found = evidence && "passages" in evidence ? evidence : null;
      const evidenceFile = found ? found.file : (evidence as BundleFile | null);
      const turnContext = bundle?.context && found ? { ...bundle.context, label: `${bundle.context.label} · Auto-retrieved: ${found.passages} course passage${found.passages === 1 ? "" : "s"}` } : bundle?.context;
      const turnFiles = [...(bundle?.files ?? []), ...(evidenceFile ? [evidenceFile] : []), ...(audio && inline ? [audio] : [])];
      // Offline (FT-032): kept as asked, with its context and the section it was asked from, and
      // sent once when the connection comes back. Attachments that go up in parts can't wait.
      // One key for this question, sent with the first attempt too: if that reached the server but its
      // reply didn't come back, the queued retry finds the same turn instead of asking twice.
      const clientRequestId = newRequestId();
      const queue = async (threadId = thread?.id ?? null) => {
        if (inputs.length) throw new Error("You're offline: a question with attachments needs a connection. Ask without them, or try again online.");
        const s = thread ? { agent: thread.agent, options: thread.options } : (pendingSettings ?? newChatSettings(defaults, defaultModel));
        await enqueueAsk({
          clientRequestId, notebookId: p.notebookId, sectionId: bundle?.context?.sectionIds?.[0] ?? null, threadId,
          agent: s.agent, threadOptions: { ...s.options, ...toolsOf(s.options) }, question: text, files: turnFiles, context: turnContext,
          options: { ...s.options, ...toolsOf(s.options), allowEdits: (bundle?.options.allowEdits ?? true) || toolsOf(s.options).allowCode, ...extra },
        });
        const sentText = text.trim();
        if (draftNow.current.trim() === sentText) setDraft("");
      };
      if (typeof navigator !== "undefined" && navigator.onLine === false) return await queue();
      let target: ThreadSummary;
      try {
        target = thread ?? (await create());
      } catch (e) {
        if (isOffline(e)) return await queue();
        throw e;
      }
      const tools = toolsOf(target.options);
      setOutgoing((o) => o && { ...o, stage: "sending", bytes: turnFiles.reduce((n, f) => n + (("text" in f ? f.text : f.base64) ?? "").length, 0) });
      const clock = clientClock();
      const sentAt = Date.now();
      const trace = { ...marks, "client.sent": sentAt, ...(clock ? { "client.clock_offset": clock.offset, "client.clock_rtt": clock.rtt } : {}) };
      const sendNow = () => api.sendTurn(target.id, {
        clientRequestId,
        trace,
        question: text,
        files: turnFiles,
        uploads: api.uploadSpecs(inputs),
        context: turnContext,
        // Running code needs the writable job folder, so it brings edits with it.
        options: {
          ...target.options,
          ...tools,
          allowEdits: (bundle?.options.allowEdits ?? true) || tools.allowCode,
          ...extra,
        },
      });
      let sent: Awaited<ReturnType<typeof api.sendTurn>>;
      try {
        sent = await sendNow();
      } catch (e) {
        if (isOffline(e)) return await queue(target.id);
        throw e;
      }
      const responseAt = Date.now();
      if (sent.serverTime) noteServerTime(sent.serverTime, sentAt, responseAt);
      markLocal(sent.turn.jobId, "client.response", responseAt);
      // A new chat's first message goes before any poll has measured the clock; its own round trip just did.
      const measured = clientClock();
      reportMarks(sent.turn.jobId, {
        "client.response": responseAt,
        ...(!clock && measured ? { "client.clock_offset": measured.offset, "client.clock_rtt": measured.rtt } : {}),
      });
      // Known at once, so polling treats the reply as running even if a fetch already in flight
      // (one that started before the turn existed) comes back without it.
      if (selected.current === target.id) {
        turnsRef.current = api.mergeTurns(turnsRef.current, [sent.turn]);
        setTurns((old) => api.mergeTurns(old, [sent.turn]));
      }
      setOutgoing(null);
      await api.uploadTurnInputs(sent.turn.jobId, inputs, onProgress);
      // Clears the box only if it still holds what was sent: not a draft typed during a slow
      // upload, nor one a toolbar prompt (which sends its own text) found there.
      const sentText = text.trim();
      if (selected.current === target.id && draftNow.current.trim() === sentText) setDraft("");
      flushDrafts();
      if (readDraft(target.id).trim() === sentText) writeDraft(target.id, "");
      refresh();
    } finally {
      setOutgoing(null);
      setBusy(false);
    }
  };
  const actionNow = (kind: string, t: Turn) =>
    run(async () => {
      if (kind === "copy") return navigator.clipboard.writeText(t.output);
      if (kind === "stop") return api.cancelTurn(t.jobId);
      if (kind === "regenerate") return api.regenerateTurn(id, t.turn);
      if (kind === "retry") {
        if (t.turn === turns.at(-1)?.turn)
          return api.regenerateTurn(id, t.turn);
        const data = await api.editTurn(id, t.turn, t.question);
        select(data.thread.id);
        setThread(data.thread);
      }
    });
  const list: ThreadListProps = {
    now,
    threads: groupThreads(threads, filter, p.notebookId).filter(
      (t) => t.id !== pending?.id,
    ),
    selected: id,
    seen,
    search,
    setSearch,
    filter,
    setFilter,
    select,
    create: () => run(create),
    action: rowAction,
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const input = (e.target as HTMLElement).matches(
        "input,textarea,select,[contenteditable=true]",
      );
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (collapsed) setCollapsed(false);
        document
          .querySelector("[data-chat-switcher]")
          ?.dispatchEvent(new Event("chat-open-switcher"));
        setTimeout(
          () =>
            [
              ...document.querySelectorAll<HTMLInputElement>(
                "[data-chat-search]",
              ),
            ]
              .find((el) => el.offsetParent !== null)
              ?.focus(),
          0,
        );
      }
      if (e.altKey && e.code === "KeyN") {
        e.preventDefault();
        run(create);
      }
      if (e.altKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
        e.preventDefault();
        const i = list.threads.findIndex((t) => t.id === id);
        const next = list.threads[i + (e.key === "ArrowUp" ? -1 : 1)];
        if (next) select(next.id);
      }
      if (e.key === "/" && !input) {
        e.preventDefault();
        document
          .querySelector<HTMLTextAreaElement>("[data-chat-composer]")
          ?.focus();
      }
    };
    if (p.visible) window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  // One identity for the turns' buttons, always running the latest code.
  const latestAction = useRef(actionNow);
  useLayoutEffect(() => {
    latestAction.current = actionNow;
  });
  const action = useCallback((kind: string, t: Turn) => latestAction.current(kind, t), []);

  return {
    list,
    thread,
    turns,
    fromIpad,
    // Only in the chat it was asked in (or a new one), not one opened while it sends.
    outgoing: outgoing && (outgoing.threadId === null || outgoing.threadId === id) ? outgoing : null,
    id,
    settings,
    setSettings,
    defaultModel,
    setDefaultModel,
    disabledModels,
    accounts,
    fallbackModels: !catalog?.length,
    modelLabel,
    priceOf,
    loading: !!id && loadedId !== id,
    focusComposer,
    draft,
    setDraft,
    busy,
    error,
    bridge,
    now,
    pending,
    undoTimer,
    setPending,
    collapsed,
    setCollapsed,
    patch,
    rowAction,
    run,
    select,
    setThread,
    action,
    send,
    refresh,
    /** Whether the open chat's live query is connected right now. */
    realtime,
  };
}

/** During a study-session activity in this notebook's course: the course passages that bear on the question (FT-040). */
async function autoEvidence(notebookId: string, question: string): Promise<{ file: BundleFile; passages: number } | null> {
  const { activeActivity } = await import("@/lib/daily-session");
  const a = await activeActivity();
  if (!a) return null;
  const { courseOf } = await import("@/lib/study");
  const course = await courseOf(notebookId);
  if (!course || course.id !== a.courseId) return null;
  const { retrieveCourseEvidence } = await import("@/lib/course-retrieval");
  const r = await retrieveCourseEvidence(course.id, question, a.conceptId);
  return r.file ? { file: r.file, passages: r.passages.length } : null;
}
