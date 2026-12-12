import { useLiveQuery } from "dexie-react-hooks";
import { useNavigate } from "react-router";
import { useState } from "react";
import { Icon } from "./Icons";
import * as chat from "@/lib/chat-api";
import { showNotice } from "@/lib/course-jobs";
import { db } from "@/lib/db";
import { lecternHost } from "@/lib/lectern";
import { writePosition } from "@/lib/position";
import { liveSections } from "@/lib/store";
import { latestRemoteSession, resolveSessionRestore, stashRestore, type SessionLookups } from "@/lib/study-session";
import type { NotebookEntity } from "@/lib/types";

/** What this device can check of a session: its notebooks and pages, its chats, the Mac's lectures. */
export const sessionLookups: SessionLookups = {
  notebook: async (id) => ((await db.entities.get(id)) as NotebookEntity | undefined) ?? null,
  sections: (id) => liveSections(id),
  chatExists: async (id) => { await chat.getThread(id); return true; },
  lectureReachable: async () => !!(await lecternHost()),
};

const DISMISSED = "padsync.resume.dismissed";

/**
 * Resume what another device was studying (FT-021): its notebook at its page, the chat beside it,
 * the lecture at its time, the selected passage. Whatever this device can't restore is named, and
 * the rest still comes back.
 */
/** The session another device left to resume here, with Resume and Not now; null when there's none. */
export function useResumeSession() {
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState(() => { try { return sessionStorage.getItem(DISMISSED) ?? ""; } catch { return ""; } });
  const found = useLiveQuery(async () => {
    const s = await latestRemoteSession();
    if (!s) return null;
    const nb = (await db.entities.get(s.notebookId)) as NotebookEntity | undefined;
    const sections = nb && !nb.deleted ? await liveSections(nb.id) : [];
    const page = s.sectionId ? sections.findIndex((x) => x.id === s.sectionId) : -1;
    return { s, title: nb && !nb.deleted ? nb.data.title : null, page };
  }, []);
  if (!found?.s?.device || `${found.s.device}:${found.s.at}` === dismissed) return null;
  const s = found.s;
  const from = found.s.sourceDeviceKind === "ipad" ? "iPad" : found.s.sourceDeviceKind === "phone" ? "iPhone" : "Mac";
  const resume = async () => {
    const r = await resolveSessionRestore(found.s, sessionLookups);
    if (!r.notebookId) {
      showNotice({ tone: "error", message: "The notebook you were studying on the other device was deleted." });
      return;
    }
    if (r.sectionId) writePosition(r.notebookId, { sectionId: r.sectionId, offsetY: r.offsetY });
    stashRestore(r);
    navigate(`/notebook?id=${encodeURIComponent(r.notebookId)}`);
  };
  const dismiss = () => {
    const key = `${found.s.device}:${found.s.at}`;
    setDismissed(key);
    try { sessionStorage.setItem(DISMISSED, key); } catch { /* this visit only */ }
  };
  return { found, from, notebookId: s.notebookId, resume, dismiss };
}

/**
 * The home strip's Resume chip. Left out when the sidebar's "On your iPad" row already shows that
 * notebook (`hideNotebook`): the row carries Resume then, so the notebook isn't shown twice (H-095).
 */
export function ResumeBanner({ hideNotebook }: { hideNotebook?: string }) {
  const session = useResumeSession();
  if (!session || (hideNotebook && session.notebookId === hideNotebook)) return null;
  const { found, from, resume, dismiss } = session;
  return (
    <div role="status" data-resume-session className="flex min-w-0 items-center gap-2 text-sm text-slate-800">
      <Icon name="tablet" className="shrink-0 text-slate-500" />
      <span className="min-w-0 truncate">
        <span className="sr-only">Continue where you were on your {from}: </span><span className="font-medium">{found.title ?? "a deleted notebook"}</span>
        {found.page >= 0 ? `, page ${found.page + 1}` : ""}
        {[found.s.chatThreadId && "chat", found.s.lecture && "lecture", found.s.selectedPassage && "selection"].filter(Boolean).length
          ? ` with its ${[found.s.chatThreadId && "chat", found.s.lecture && "lecture", found.s.selectedPassage && "selection"].filter(Boolean).join(", ")}` : ""}
      </span>
      <button type="button" className="btn btn-secondary btn-sm" title={`Continue where you were on your ${from}`} onClick={() => void resume()}>Resume</button>
      <button type="button" className="btn btn-ghost btn-sm px-1.5" aria-label="Not now" onClick={dismiss}><Icon name="x" /></button>
    </div>
  );
}
