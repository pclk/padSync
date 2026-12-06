// Spoken cues for a dialogue turn (docs/developer/09-chat-and-voice.md): what the agent is doing that takes a
// while, so the device can say "Let me search the web" in a voice it recorded ahead instead of
// leaving you in silence. The bridge adds one when the agent starts a tool; the device asks for them
// over the Lecture tunnel (bridge/lectern.ts /api/cues), waiting until there is one or the turn ends.
// Erasable TypeScript only (see lib.ts).

/** search: the web; look: your page or files; consult: another model (bridge/harness.ts); work: anything else. */
export type CueKind = "search" | "look" | "consult" | "work";

/** The cue for a tool, by the name its CLI gives it (Claude's WebSearch, Codex's web_search, padSync's spawn_agent…). */
export function cueFor(tool: string): CueKind {
  if (/search|fetch|browse|web|url/i.test(tool)) return "search";
  if (/spawn_agent|wait|check_task|subagent/i.test(tool)) return "consult";
  if (/read|glob|grep|file|view|list/i.test(tool)) return "look";
  return "work";
}

/** A finished turn's cues are kept this long, for a device that asks late. */
const KEEP_MS = 60_000;

interface Entry {
  cues: CueKind[];
  done: boolean;
  waiters: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
}

export class CueBoard {
  private jobs = new Map<string, Entry>();

  private entry(jobId: string) {
    let e = this.jobs.get(jobId);
    if (!e) this.jobs.set(jobId, (e = { cues: [], done: false, waiters: new Set() }));
    return e;
  }

  private wake(e: Entry) {
    for (const w of e.waiters) w();
    e.waiters.clear();
  }

  /** The agent started something that takes a while; each kind is said once a turn. */
  add(jobId: string, kind: CueKind) {
    const e = this.entry(jobId);
    if (e.done || e.cues.includes(kind)) return;
    e.cues.push(kind);
    this.wake(e);
  }

  /** The turn is over: a device waiting hears so, and the cues go a minute later. */
  end(jobId: string) {
    const e = this.entry(jobId);
    e.done = true;
    this.wake(e);
    clearTimeout(e.timer);
    e.timer = setTimeout(() => this.jobs.delete(jobId), KEEP_MS);
    e.timer.unref?.();
  }

  /** The cues after the first `after`, once there are any, the turn ends, `timeoutMs` passes or `signal` aborts. */
  async wait(jobId: string, after: number, timeoutMs: number, signal?: AbortSignal): Promise<{ cues: CueKind[]; done: boolean }> {
    const e = this.entry(jobId);
    if (e.cues.length <= after && !e.done && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          e.waiters.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        e.waiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    // Asked about a turn this bridge never ran (or long gone): nothing will come, so don't keep the entry.
    if (!e.cues.length && !e.done && e.waiters.size === 0 && !e.timer) this.jobs.delete(jobId);
    return { cues: e.cues.slice(after), done: e.done };
  }
}
