// A course run's AI steps, sent to padSync as they stream (src/lib/run-steps.ts, docs/developer/10-courses-and-pipeline.md
// "Watching a run"). Every model call the pipeline makes is one card: what it was given, its
// thinking and text as they arrive, what it wrote, and (once code has checked it) what was kept and
// what was dropped and why. Cards are sent at most every STEP_SEND_MS, a dozen per request, and a
// padSync that doesn't know steps yet (an older Worker) turns them off for the run, nothing more.
// Erasable TypeScript only (see lib.ts).

/** Mirrors src/lib/run-steps.ts RUN_PHASES. */
export const RUN_PHASES = ["concepts", "assign", "plan", "coverage", "outline", "maths", "breakdown", "clips", "write", "summary", "check", "personal", "judge"] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

/** Mirrors src/lib/run-steps.ts. */
export const MAX_STEP_THINKING = 12_000;
export const MAX_STEP_OUTPUT = 12_000;
export const MAX_STEP_OUTCOME = 6_000;
const MAX_PROGRESS = 1000;
const MAX_ERROR = 2000;
const MAX_TITLE = 80;

export interface RunStep {
  id: string;
  title: string;
  phase?: RunPhase;
  source?: { id: string; name: string };
  agent: string;
  account: string;
  model: string;
  effort?: string;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  thinking?: string;
  progress?: string;
  output?: string;
  outcome?: string;
  error?: string;
  inputs?: { name: string; chars: number }[];
}

export interface StepModel {
  agent: string;
  account: string;
  model: string;
  effort?: string;
}

const STEP_SEND_MS = 700;
const BATCH = 12;

/** The end of a long text, marked as cut. */
export const tail = (s: string, max: number) => (s.length > max ? `…${s.slice(s.length - max + 1)}` : s);
/** The start of a long text, marked as cut. */
export const head = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 12)}\n…(cut here)` : s);

/** Phase from a label, for callers that don't say (older call sites, tests). */
export function phaseOf(label: string): RunPhase | undefined {
  const l = label.toLowerCase();
  if (/check/.test(l)) return "check";
  if (/summary/.test(l)) return "summary";
  if (/for you/.test(l)) return "personal";
  if (/judge/.test(l)) return "judge";
  if (/write/.test(l)) return "write";
  if (/tidy|clip/.test(l)) return "clips";
  if (/maths|transcri/.test(l)) return "maths";
  if (/breakdown|passages/.test(l)) return "breakdown";
  if (/textbook|outline|syllabus/.test(l)) return "outline";
  if (/concept/.test(l)) return "concepts";
  return undefined;
}

/**
 * What a step wrote, for its card: a line of counts (arrays and keyed objects in its JSON) above
 * the JSON itself, so the student sees both the shape and the content.
 */
export function describeOutput(raw: unknown): string {
  if (raw === null || raw === undefined) return "It wrote nothing.";
  const counts: string[] = [];
  if (Array.isArray(raw)) counts.push(`${raw.length} item${raw.length === 1 ? "" : "s"}`);
  else if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) counts.push(`${k}: ${v.length}`);
      else if (v && typeof v === "object") counts.push(`${k}: ${Object.keys(v).length} entr${Object.keys(v).length === 1 ? "y" : "ies"}`);
    }
  }
  const json = JSON.stringify(raw, null, 1);
  const body = head(json, MAX_STEP_OUTPUT - 400);
  return `${counts.length ? `${counts.slice(0, 12).join(" · ")}\n\n` : ""}\`\`\`json\n${body}\n\`\`\``;
}

/** Sends a run's steps as they change. One per pipeline job. */
export class StepLog {
  private steps = new Map<string, RunStep>();
  private byLabel = new Map<string, string>();
  private dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> | null = null;
  private n = 0;
  private closed = false;
  private off = false;
  private readonly post: (steps: RunStep[]) => Promise<unknown>;
  private readonly log: (s: string) => void;
  private readonly model: StepModel;

  constructor(o: { post: (steps: RunStep[]) => Promise<unknown>; log: (s: string) => void; model: StepModel; lastStep?: number }) {
    this.n = o.lastStep ?? 0;
    this.post = o.post;
    this.log = o.log;
    this.model = o.model;
  }

  /** A model call starting; returns its id (a1, a2…), the prefix its sub-agents' cards take. */
  start(t: { title: string; phase?: RunPhase; source?: RunStep["source"]; inputs?: Record<string, string | Uint8Array> }, model = this.model): string {
    const id = `a${++this.n}`;
    const now = Date.now();
    const inputs = Object.entries(t.inputs ?? {}).slice(0, 24).map(([name, v]) => ({ name: name.slice(0, 120), chars: typeof v === "string" ? v.length : v.byteLength }));
    this.steps.set(id, {
      id,
      title: t.title.slice(0, MAX_TITLE) || "AI step",
      ...(t.source ? { source: t.source } : {}),
      ...(t.phase ?? phaseOf(t.title) ? { phase: t.phase ?? phaseOf(t.title) } : {}),
      agent: model.agent,
      account: model.account,
      model: model.model,
      ...(model.effort ? { effort: model.effort } : {}),
      status: "running",
      createdAt: now,
      startedAt: now,
      ...(inputs.length ? { inputs } : {}),
    });
    this.byLabel.set(t.title, id);
    this.touch(id, true);
    return id;
  }

  thinking(id: string, full: string) {
    this.patch(id, { thinking: tail(full, MAX_STEP_THINKING) });
  }

  text(id: string, full: string) {
    this.patch(id, { progress: tail(full, MAX_PROGRESS) });
  }

  /** The call ended: what it wrote (or why it failed). */
  finish(id: string, r: { status: "done" | "error" | "cancelled"; raw?: unknown; error?: string }) {
    this.patch(id, {
      status: r.status,
      endedAt: Date.now(),
      ...(r.status === "done" ? { output: describeOutput(r.raw) } : {}),
      ...(r.error ? { error: r.error.slice(0, MAX_ERROR) } : {}),
    }, true);
  }

  /**
   * What code made of a step's output (the latest step with this title): kept, dropped and why.
   * Added to what's there, so a step checked in two passes shows both.
   */
  outcome(title: string, markdown: string) {
    const id = this.byLabel.get(title);
    const s = id ? this.steps.get(id) : undefined;
    if (!s || !markdown.trim()) return;
    this.patch(s.id, { outcome: head(s.outcome ? `${s.outcome}\n\n${markdown}` : markdown, MAX_STEP_OUTCOME) }, true);
  }

  list(): RunStep[] {
    return [...this.steps.values()];
  }

  /** Sends what's left; call before the job's final update. */
  async close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.sending;
    await this.flush();
  }

  private patch(id: string, p: Partial<RunStep>, now = false) {
    const s = this.steps.get(id);
    if (!s) return;
    this.steps.set(id, { ...s, ...p });
    this.touch(id, now);
  }

  private touch(id: string, now: boolean) {
    if (this.off || this.closed) return;
    this.dirty.add(id);
    if (this.timer && !now) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, now ? 0 : STEP_SEND_MS);
    this.timer.unref?.();
  }

  private async flush(): Promise<void> {
    if (this.off) return;
    if (this.sending) {
      await this.sending;
      if (!this.dirty.size) return;
    }
    const ids = [...this.dirty];
    if (!ids.length) return;
    this.dirty.clear();
    this.sending = (async () => {
      for (let i = 0; i < ids.length; i += BATCH) {
        const batch = ids.slice(i, i + BATCH).map((id) => this.steps.get(id)!).filter(Boolean);
        try {
          await this.post(batch);
        } catch (e) {
          const status = (e as { status?: number }).status;
          if (status === 401 || status === 409) {
            this.off = true; // The token or this run's lease is no longer valid.
            return;
          }
          if (status === 404 || status === 400) {
            // An older padSync: no steps this run (the progress lines still go).
            this.off = true;
            this.log(`steps: padSync doesn't take a run's steps yet (${(e as Error).message}); progress lines only`);
            return;
          }
          for (const s of batch) this.dirty.add(s.id);
        }
      }
    })().finally(() => (this.sending = null));
    await this.sending;
    // Changes that arrived while sending go in the next round.
    if (this.dirty.size && !this.timer && !this.off) this.touch([...this.dirty][0], false);
  }
}
