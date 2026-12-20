// Chat threads (docs/developer/09-chat-and-voice.md): shared by the API routes, the client wrapper
// (src/lib/chat-api.ts) and the side panel. Each turn is one `jobs` row with kind "chat".

export type ChatAgent = "claude" | "codex" | "antigravity";
export type TurnStatus = "uploading" | "queued" | "running" | "done" | "error" | "cancelled";

/** Models hidden from the chat model picker, per account id (e.g. { claude: ["haiku"] }). */
export type DisabledModels = Record<string, string[]>;

export interface ChatOptions {
  model?: string;
  effort?: string;
  webSearch?: boolean;
  allowEdits?: boolean;
  allowCode?: boolean;
  /** Which login on the Mac runs it, such as "claude_work" or "codex_work". */
  account?: string;
  /** A turn of dialogue mode (src/lib/dialogue.ts): spoken question, reply read aloud. */
  dialogue?: boolean;
  /** The client supports a silent Markdown reference when the tutor chooses to include one. */
  dialogueVisual?: boolean;
  /** A turn the Mac added: background sub-agents' answers, handed back to the lead (docs/developer/09-chat-and-voice.md). */
  followup?: boolean;
}

/** A model one of the Mac's logins can run (bridge/catalog.ts sends these). */
export interface CatalogModel {
  id: string;
  label: string;
  description?: string;
  badge?: string;
  /** Older or less common: listed under "More models". */
  more?: boolean;
  efforts: string[];
  defaultEffort?: string;
  contextWindow?: number;
}

export interface CatalogAccount {
  bridge?: {
    library: boolean; python: boolean; web: boolean; warm: boolean;
    canvas: boolean; panopto: boolean; calendar: boolean; speech: boolean; lectern: boolean;
    firstTextMs?: number;
  };
  /** "claude", or a Codex home's name ("codex", "codex_work"). */
  id: string;
  agent: ChatAgent;
  label: string;
  /** e.g. "you@example.com · Plus" */
  detail?: string;
  defaultModel?: string;
  defaultEffort?: string;
  models: CatalogModel[];
}

/** One window of a login's plan (bridge/usage.ts): how much of it is used and when it starts over. */
export interface UsageWindow {
  /** "five_hour", "seven_day", … or for Codex the window's length ("300m"). */
  id: string;
  label: string;
  /** 0–100. */
  usedPercent: number;
  windowMins?: number;
  /** Unix ms. */
  resetsAt?: number;
}

/** How much of a Claude or Codex login's plan is used. Antigravity shows none. */
export interface AccountUsage {
  account: string;
  agent: "claude" | "codex";
  /** When the Mac took the reading (Unix ms). */
  at: number;
  windows: UsageWindow[];
  limited?: boolean;
  plan?: string;
}

export interface UsageResponse {
  accounts: AccountUsage[];
}

export interface CatalogResponse {
  /** null until a bridge has sent one (older bridges never do). */
  accounts: CatalogAccount[] | null;
  updatedAt: string | null;
}

/** What a turn sent from the notebook, for the chip on the user message. */
export interface ContextSummary {
  scope: "none" | "section" | "sections" | "selection" | "notebook" | "cards" | "sources";
  sectionIds: string[];
  label: string;
  bytes: number;
  tokens: number;
}

export interface FileInfo {
  path: string;
  mime: string;
  size: number;
}

export interface ThreadSummary {
  id: string;
  /** "" when the thread is not tied to a notebook. */
  notebookId: string;
  title: string;
  agent: ChatAgent;
  options: ChatOptions;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastMessageAt: string | null;
  turnCount: number;
  lastStatus: TurnStatus | null;
  /** Start of the last reply (or question), one line. */
  preview: string;
  forkedFrom: { threadId: string; turn: number } | null;
}

export type SubtaskStatus = "queued" | "running" | "done" | "error" | "cancelled";

/** A sub-agent the lead model called on during a turn (bridge/harness.ts), shown as a card under the reply. */
export interface Subtask {
  id: string;
  title: string;
  agent: ChatAgent;
  account: string;
  model: string;
  effort?: string;
  status: SubtaskStatus;
  /** It keeps working after the lead's reply; its answer comes back as a new turn. */
  background?: boolean;
  /** The last of what it has written, while it runs. */
  progress?: string;
  /** Its answer, shortened for the card. */
  output?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** The student asked to stop it; the Mac hasn't yet. */
  cancelRequested?: boolean;
}

export interface Turn {
  jobId: string;
  turn: number;
  question: string;
  context: ContextSummary | null;
  attachments: FileInfo[];
  /** Latency stamps, epoch ms per machine (src/lib/chat-trace.ts). */
  trace?: Record<string, number>;
  agent: ChatAgent;
  options: ChatOptions;
  status: TurnStatus;
  /** Reply text starting at `outputOffset` (0 unless the request asked for a delta). */
  output: string;
  outputOffset: number;
  /** The agent's thinking, and text it wrote before using a tool, from `thinkingOffset` on. */
  thinking?: string;
  thinkingOffset?: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** The turn's last change in the room's sequence: orders changes within one millisecond. Absent from older servers. */
  rev?: number;
  /** Revisions of the output and thinking: a delta extends only the revision it was cut from. */
  outputRev?: number;
  thinkingRev?: number;
  finishedAt: string | null;
  resultFiles: FileInfo[];
  /** Sub-agents the lead called on (docs/developer/09-chat-and-voice.md). */
  subtasks?: Subtask[];
}

export interface ThreadListResponse {
  threads: ThreadSummary[];
  bridgeSeenAt: string | null;
}

export interface ThreadResponse {
  thread: ThreadSummary;
  /** Only turns updated after `since`, when it was given. */
  turns: Turn[];
  bridgeSeenAt: string | null;
  /** Server time; pass it back as `since` on the next poll (older servers). */
  now: string;
  /** Where the next poll starts (`sinceRev`); absent from older servers. */
  rev?: number;
  /** Server clock (epoch ms) just before responding, for latency traces. */
  serverTime?: number;
}

export interface NewThread {
  /** A retry with the same key gets the chat the first one made (FT-032). */
  clientRequestId?: string;
  notebookId: string;
  agent: ChatAgent;
  options: ChatOptions;
  title?: string;
}

export interface ThreadPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  agent?: ChatAgent;
  options?: ChatOptions;
}

/** `files` and `uploads` have the same shape and limits as an ask job (worker/src/api/jobs.ts). */
export interface NewTurn<F = unknown, U = unknown> {
  question: string;
  files: F[];
  uploads: U[];
  context?: ContextSummary;
  options?: ChatOptions;
  /** The device's own latency stamps from before the request ("client.*"). */
  trace?: Record<string, number>;
  /** A retry with the same key gets the turn the first one made (FT-032). */
  clientRequestId?: string;
}

/** Width class of the Mac side panel: "chat" is the wide 75% layout (src/lib/layout-mode.ts). */
export type PanelMode = "drawing" | "chat";
