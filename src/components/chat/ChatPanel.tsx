import "@/lib/rich-styles";
import { InlineError } from "../Quiet";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "@/lib/chat-api";
import type { PanelMode } from "@/lib/chat-types";
import { exportMarkdown, flushDrafts, pollDelay, saveDraftSoon, writeDraftNow } from "@/lib/chat-ui";
import { latencyReport } from "@/lib/chat-trace";
import { suggestedCommand } from "@/lib/pipeline-workspace";
import { useIsMac } from "./LatencyTrace";
import { useChat } from "./useChat";
import { startStudyRecorder } from "@/lib/study";
import { Composer } from "./Composer";
import { Conversation } from "./Conversation";
import { Icon, type IconName } from "../Icons";
import { ThreadList } from "./ThreadList";
import { ThreadSwitcher } from "./ThreadSwitcher";
import { MenuItem, usePopover } from "./Popover";
import type { ContextProps } from "./ContextPicker";
import { CITATION_EVENT, type CitationAnchor, type CitationRequest } from "@/lib/citations";
import { CitationViewer } from "../CitationViewer";
import { startOutbox } from "@/lib/offline-ask";
import { QueuedAsks } from "./QueuedAsks";
export function ChatPanel(
  p: ContextProps & { initialThread?: string; desktop?: boolean; mode: PanelMode; visible: boolean },
) {
  const { open: menuOpen, setOpen: setMenuOpen, ref: menuRef } = usePopover();
  // A citation in an answer, opened beside it (FT-017).
  const [citing, setCiting] = useState<CitationAnchor | null>(null);
  useEffect(() => {
    if (!p.visible) return;
    const open = (e: Event) => { const d = (e as CustomEvent<CitationRequest>).detail; if (d.origin === "chat") setCiting(d.anchor); };
    window.addEventListener(CITATION_EVENT, open);
    return () => window.removeEventListener(CITATION_EVENT, open);
  }, [p.visible]);
  const c = useChat(p);
  const { thread, turns, id } = c;
  const lastTurn = turns.at(-1);
  const suggestion = p.source?.command && lastTurn?.status === "done" && suggestedCommand(lastTurn.output);
  const [receipt, setReceipt] = useState({id:"", message:""});
  // Turns about a course concept's section go to its study record (lib/study.ts).
  useEffect(() => startStudyRecorder(), []);
  // Questions asked offline go when the connection comes back (lib/offline-ask.ts).
  useEffect(() => startOutbox(), []);
  // A draft saved while typing pauses is saved at once when the page goes away, or the panel does.
  useEffect(() => {
    const flush = () => flushDrafts();
    const hidden = () => document.visibilityState === "hidden" && flushDrafts();
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
      flushDrafts();
    };
  }, []);
  // The conversation's handlers keep one identity, so typing a draft never re-renders its turns.
  const latest = useRef({ c, id });
  useLayoutEffect(() => {
    latest.current = { c, id };
  });
  const suggest = useCallback((text: string) => {
    const { c, id } = latest.current;
    c.setDraft(text);
    writeDraftNow(id, text);
    c.focusComposer();
  }, []);
  const edit = useCallback(async (turn: { turn: number }, question: string) => {
    const { c, id } = latest.current;
    const data = await api.editTurn(id, turn.turn, question);
    c.select(data.thread.id);
    c.setThread(data.thread);
    c.refresh();
  }, []);
  const fork = useCallback(async (turn: { turn: number }, question: string) => {
    const { c, id } = latest.current;
    const data = await api.forkThread(id, turn.turn - 1);
    c.select(data.thread.id);
    c.setThread(data.thread);
    c.setDraft(question);
    writeDraftNow(data.thread.id, question);
    c.refresh();
  }, []);
  const isMac = useIsMac();
  const wide = p.mode === "chat";
  const running = turns.some((t) =>
    ["queued", "running", "uploading"].includes(t.status),
  );
  // A connected bridge claims a new turn within a second or two; it no longer checks in on a timer
  // (that kept Neon from scaling to zero), so a turn left queued is what says it's away. A turn
  // behind one still running is only waiting its turn.
  const bridgeAway =
    !turns.some((t) => t.status === "running" || t.status === "uploading") &&
    turns.some((t) => t.status === "queued" && c.now - Date.parse(t.createdAt) > 15000);
  const threadActions: [string, IconName, string, () => void][] = thread
    ? [
        [
          "fork",
          "fork",
          "Fork from here",
          () =>
            c.run(async () => {
              const data = await api.forkThread(id, turns.at(-1)?.turn ?? 0);
              c.select(data.thread.id);
              c.setThread(data.thread);
            }),
        ],
        [
          "copy",
          "copy",
          "Copy as Markdown",
          () =>
            c.run(() =>
              navigator.clipboard.writeText(exportMarkdown(thread, turns)),
            ),
        ],
        ["export", "download", "Export Markdown", () => c.rowAction("export", thread)],
        ...(isMac
          ? ([
              [
                "latency",
                "activity",
                "Copy latency report",
                () =>
                  c.run(() =>
                    navigator.clipboard.writeText(
                      latencyReport(thread, turns, {
                        device: navigator.userAgent,
                        pollMs: { active: pollDelay("thread", true, c.realtime()), idle: pollDelay("thread", false, c.realtime()) },
                        bridgePollMs: 3000, // bridge/padsync-bridge.ts POLL_MS (30 min once its own live query connects)
                        realtime: c.realtime(),
                      }),
                    ),
                  ),
              ],
            ] as [string, IconName, string, () => void][])
          : []),
        [
          thread.pinned ? "unpin" : "pin",
          "pin",
          thread.pinned ? "Unpin" : "Pin",
          () => c.rowAction(thread.pinned ? "unpin" : "pin", thread),
        ],
        ["archive", "archive", thread.archived ? "Unarchive" : "Archive", () => c.rowAction(thread.archived ? "unarchive" : "archive", thread)],
        ["delete", "trash", "Delete", () => c.rowAction("delete", thread)],
      ]
    : [];
  return (
    <div data-chat-root className="relative flex min-h-0 w-full bg-white">
      {citing && (
        // Over the chat, which stays as it was underneath (its scroll position kept for Back).
        <div className="absolute inset-0 z-30">
          <CitationViewer anchor={citing} onBack={() => setCiting(null)} backLabel="Back to the answer" />
        </div>
      )}
      {wide && !c.collapsed && (
        <aside className="flex w-64 shrink-0 flex-col border-r border-slate-200 bg-slate-50">
          <ThreadList {...c.list} />
        </aside>
      )}
      <div className="relative flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-1 px-2 pointer-coarse:h-14">
          {wide && (
            <button
              className="icon-btn h-8 w-8 pointer-coarse:h-10 pointer-coarse:w-10"
              aria-label={c.collapsed ? "Show chats" : "Hide chats"}
              title={c.collapsed ? "Show chats" : "Hide chats"}
              onClick={() => c.setCollapsed(!c.collapsed)}
            >
              <Icon name="sidebar" />
            </button>
          )}
          {wide ? (
            thread ? (
              <input
                aria-label="Chat title"
                className="h-8 min-w-0 flex-1 truncate rounded-lg bg-transparent px-2 text-sm font-semibold text-slate-800 outline-none hover:bg-slate-100 focus:bg-slate-100"
                key={thread.id + thread.title}
                defaultValue={thread.title}
                placeholder="New chat"
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  if (e.target.value !== thread.title)
                    c.patch({ title: e.target.value });
                }}
              />
            ) : (
              <span className="flex-1 px-2 text-sm font-semibold text-slate-800">New chat</span>
            )
          ) : (
            <ThreadSwitcher {...c.list} title={thread?.title ?? ""} />
          )}
          {(!wide || c.collapsed) && (
            <button
              className="icon-btn h-8 w-8 pointer-coarse:h-10 pointer-coarse:w-10"
              aria-label="New chat"
              title="New chat (⌥N)"
              onClick={c.list.create}
            >
              <Icon name="compose" />
            </button>
          )}
          {thread && (
            <div ref={menuRef} className="relative">
              <button
                data-popover-trigger
                className="icon-btn h-8 w-8 pointer-coarse:h-10 pointer-coarse:w-10"
                aria-label="Chat actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(!menuOpen)}
              >
                <Icon name="more" />
              </button>
              {menuOpen && (
                <div role="menu" className="absolute right-0 top-full z-40 mt-1 w-48 pointer-coarse:w-60 rounded-xl border border-slate-200 bg-white p-1 shadow-lift">
                  {threadActions.map(([key, icon, label, fn]) => (
                    <MenuItem
                      key={key}
                      danger={key === "delete"}
                      onClick={() => {
                        setMenuOpen(false);
                        fn();
                      }}
                    >
                      <Icon name={icon} /> {label}
                    </MenuItem>
                  ))}
                </div>
              )}
            </div>
          )}
        </header>
        {c.error && (
          <InlineError className="mx-3 mb-1" message={c.error.split("\n")[0]} detail={c.error} />
        )}
        <Conversation
          key={id}
          turns={turns}
          fromIpad={c.fromIpad}
          outgoing={c.outgoing}
          notebookId={p.notebookId}
          sections={p.sections}
          action={c.action}
          modelLabel={c.modelLabel}
          priceOf={c.priceOf}
          accounts={c.accounts}
          loading={c.loading}
          intro={p.source?.intro}
          readingCompanion={p.desktop && !!p.reading?.companion}
          suggest={suggest}
          edit={edit}
          fork={fork}
        />
        {suggestion && lastTurn && <div className="mx-3 mb-2 rounded-lg border border-slate-200 p-2 text-xs">
          <button className="btn btn-secondary btn-sm" disabled={receipt.id === lastTurn.jobId && receipt.message === "Requested"}
            onClick={() => void p.source?.command?.(suggestion).then(() => setReceipt({id:lastTurn.jobId,message:"Requested"}), e => setReceipt({id:lastTurn.jobId,message:e.message}))}>
            Run {suggestion}
          </button>
          {receipt.id === lastTurn.jobId && <span role="status">{receipt.message}</span>}
        </div>}
        {bridgeAway && (
          <p className="mx-auto mb-1 flex max-w-[48rem] items-center gap-2 rounded-full bg-amber-50 px-3 py-1 text-xs text-amber-800">
            <Icon name="clock" /> Waiting for the bridge on your Mac
          </p>
        )}
        {c.pending && (
          <div role="status" className="mx-auto mb-1 flex items-center gap-3 rounded-full bg-slate-900 px-4 py-1.5 text-xs text-white shadow-lift">
            Chat deleted
            <button
              className="font-semibold underline-offset-2 hover:underline"
              onClick={() => {
                if (c.undoTimer.current) clearTimeout(c.undoTimer.current);
                c.setPending(null);
              }}
            >
              Undo
            </button>
          </div>
        )}
        <QueuedAsks notebookId={p.notebookId} onDelivered={c.refresh} />
        <Composer
          {...p}
          draft={c.draft}
          setDraft={(s) => {
            c.setDraft(s);
            // Saved once typing pauses, not on every keystroke (flushed on blur, switch, send, leaving).
            saveDraftSoon(id, s);
          }}
          busy={c.busy}
          visible={p.visible}
          running={running}
          settings={c.settings}
          setSettings={c.setSettings}
          defaultModel={c.defaultModel}
          setDefaultModel={c.setDefaultModel}
          disabledModels={c.disabledModels}
          accounts={c.accounts}
          fallbackModels={c.fallbackModels}
          send={c.send}
          turns={turns}
          stop={() => {
            const active = turns.find((t) =>
              ["queued", "running"].includes(t.status),
            );
            if (active) c.action("stop", active);
          }}
        />
      </div>
    </div>
  );
}
