import { db, deviceId } from "./db";
import { putEntities } from "./store";
import type { Entity } from "./types";

// The iPad app has no chat panel: its prompts go to the chat the Mac has open on the notebook,
// and the reply is read there. Two synced rows (kind "presence", deviceKind "chat", so nothing
// that looks for the iPad's place reads them) carry the hand-off:
// - `chatfocus-<device>`: the chat a computer's panel shows on a notebook, for the app to send to.
// - `chatping-<device>`: the chat the app just sent a prompt to, for the computer to show at once.

export const FOCUS_PREFIX = "chatfocus-";
export const PING_PREFIX = "chatping-";

/** How often a computer republishes its focus while its chat shows: the iPad app takes a focus
 *  older than twice this as "no Mac open" (ios/PadSync/Chat/MacChat.swift). */
export const FOCUS_REFRESH_MS = 5 * 60_000;

/** Fired on `window` when a ping arrives, so the side panel can bring the chat into view. */
export const CHAT_PING_EVENT = "padsync:chat-ping";
export interface ChatPingDetail {
  notebookId: string;
  threadId: string;
}

/** How long before a ping its turn may have been created (clocks differ between devices). */
export const PING_SLACK_MS = 60_000;

/** Whether a turn was asked by another device that pinged this chat: created no earlier than the ping allows. */
export function adoptedTurn(turn: { createdAt: string }, pings: { at: number }[]): boolean {
  const created = Date.parse(turn.createdAt);
  return Number.isFinite(created) && pings.some((p) => created >= p.at - PING_SLACK_MS);
}

export interface ChatHandoffData {
  device: string;
  deviceKind: "chat";
  chatThreadId: string;
  at: number;
}

export type ChatHandoffEntity = Entity<"presence", ChatHandoffData>;

/** Records the chat this computer's panel shows on `notebookId`. */
export async function publishChatFocus(notebookId: string, chatThreadId: string) {
  const id = FOCUS_PREFIX + deviceId();
  const prev = await db.entities.get(id);
  const data: ChatHandoffData = { device: deviceId(), deviceKind: "chat", chatThreadId, at: Date.now() };
  await putEntities([{ id, kind: "presence", notebookId, parentId: "", data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]);
}

/** The newest ping from another device on `notebookId`, if any. */
export async function latestChatPing(notebookId: string): Promise<ChatHandoffEntity | undefined> {
  const rows = (await db.entities.where("kind").equals("presence").toArray()) as unknown as ChatHandoffEntity[];
  return rows
    .filter((r) => r.id.startsWith(PING_PREFIX) && r.notebookId === notebookId && !r.deleted && r.data.device !== deviceId() && typeof r.data.chatThreadId === "string")
    .sort((a, b) => b.data.at - a.data.at)[0];
}
