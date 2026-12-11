// Plan parsing for plan.mjs (pure; tested in tests/agent-skills.test.ts).

const ID = String.raw`\d+(?:\.\d+)?[a-z]?`;
const CMD = /^(npm|npx|node|xcodebuild|swift|vitest|tsc|cd |xcrun|PENCIL_|scripts\/|bash |sh |gh )/;
const PENDING = /\bpending\b|needs (you|a person|the owner|hardware)|for the owner|physical (device|check)|\bpartly\b|not yet run|still for a person/i;

/** Expands "1.1–1.6", "3.x", "12.1" into a test for step ids. */
export function idMatcher(spec) {
  const s = spec.trim().replace(/\s+/g, "");
  const range = new RegExp(`^(${ID})[–-](${ID})$`).exec(s);
  const num = (id) => id.split(".").map((x) => parseInt(x, 10));
  if (range) {
    const [a, b] = [num(range[1]), num(range[2])];
    return (id) => { const n = num(id); return n[0] === a[0] && n[0] === b[0] ? (n[1] ?? 0) >= (a[1] ?? 0) && (n[1] ?? 0) <= (b[1] ?? 0) : false; };
  }
  const phase = /^(\d+)\.x$/.exec(s);
  if (phase) return (id) => id.split(".")[0] === phase[1] && id.includes(".");
  return (id) => id === s;
}

/** Commands (in backticks) and repo paths a step's text mentions. */
export function mentions(text) {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
  const gate = [...new Set(spans.filter((s) => CMD.test(s)))];
  const files = [...new Set(spans.filter((s) => !CMD.test(s) && /^[\w.@-]+(\/[\w.@-]+)+(\.[a-z]+)?$|^[\w-]+\.(ts|tsx|mjs|swift|md|json|yml)$/.test(s)))];
  return { gate, files };
}

/**
 * Plan text (and its optional progress-table text) → { steps: [{id, title, line, status, notes, gate, files}] }.
 * status: done | open | pending (done but a device/person check remains) | superseded | untracked.
 */
export function parsePlan(text, progressText = "") {
  const lines = text.split("\n");
  const steps = [];
  const byId = new Map();
  const add = (id, title, line, kind = "listed") => {
    if (byId.has(id)) { const s = byId.get(id); s.listed = s.listed || kind === "listed"; return s; }
    const s = { id, title: title.replace(/[*.:\s]+$/, "").replace(/^\*+|\*+$/g, "").trim(), line: line + 1, status: "open", notes: "", body: "", kind, listed: kind === "listed" };
    steps.push(s);
    byId.set(id, s);
    return s;
  };
  // Pass 1: step definitions and their bodies (text until the next definition or heading of the same or higher level).
  let current = null;
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) inCode = !inCode;
    if (inCode) { if (current) current.body += `${l}\n`; continue; }
    let m;
    if ((m = new RegExp(`^#{2,4}\\s+(${ID})\\s+(.+)$`).exec(l)) && m[1].includes(".")) current = add(m[1], m[2], i, "heading");
    else if ((m = new RegExp(`^(${ID})\\s+\\*\\*(.+?)\\*\\*`).exec(l)) && m[1].includes(".")) current = add(m[1], m[2], i, "para");
    else if ((m = /^\*\*(\d+)\.\s+(.+?)\*\*/.exec(l))) current = add(m[1], m[2], i, "phase");
    else if ((m = new RegExp(`^(\\d+\\.\\d+[a-z]?)\\s+([A-Z][^:.\\n]{2,70})[:.]`).exec(l))) current = add(m[1], m[2], i, "para");
    else if (/^#{1,3}\s/.test(l)) current = null;
    else if (/^\s*- \[[ xX]\]/.test(l)) current = null;
    if (current) current.body += `${l}\n`;
  }
  // Pass 2: checklists ("- [x] 3.1 …" with indented continuation lines).
  for (let i = 0; i < lines.length; i++) {
    const m = new RegExp(`^\\s*- \\[([ xX])\\]\\s+(${ID})\\b\\s*(.*)$`).exec(lines[i]);
    if (!m) continue;
    let notes = m[3];
    for (let j = i + 1; j < lines.length && /^\s{2,}\S/.test(lines[j]) && !/^\s*- \[/.test(lines[j]); j++) notes += ` ${lines[j].trim()}`;
    const s = add(m[2], m[3].split(/[.(]/)[0], i);
    s.checkLine = i + 1;
    s.notes = notes;
    const ticked = m[1].toLowerCase() === "x";
    s.status = ticked ? (/Pending:/i.test(notes) || /\bpending\b/i.test(notes) ? "pending" : "done") : "open";
  }
  // Pass 3: a progress table ("| 1.1–1.6 Title | done | notes |").
  const tracked = new Set();
  for (const row of progressText.split("\n")) {
    const cells = row.split("|").map((c) => c.trim());
    if (cells.length < 4) continue;
    const m = new RegExp(`^((?:\\d+\\.x|${ID})(?:\\s*[–-]\\s*${ID})?)(?![\\d.])`).exec(cells[1]);
    if (!m) continue;
    const state = cells[2].toLowerCase();
    const note = cells.slice(3).join(" | ");
    const match = idMatcher(m[1]);
    const targets = steps.filter((s) => match(s.id));
    for (const s of targets) {
      s.listed = true;
      tracked.add(s.id);
      s.notes = note;
      s.status = /superseded/.test(state) ? "superseded" : /^done/.test(state) && !/partly/.test(state) ? (PENDING.test(note) ? "pending" : "done") : /partly/.test(state) ? "pending" : "open";
    }
  }
  // A "### 3.1" heading is a step only if it reads like one (something to deliver or accept) or a
  // checklist / progress row names it; plans also number their background sections that way.
  const isStep = (s) => s.listed || s.kind === "para" || s.kind === "phase" || (/\*\*(Deliver|Acceptance)|Verification gate/i.test(s.body) || /(^|\.\s+)Done when/m.test(s.body));
  for (let i = steps.length - 1; i >= 0; i--) if (!isStep(steps[i])) { byId.delete(steps[i].id); steps.splice(i, 1); }
  // With a progress table, it is the record: a step it never mentions is "untracked" (check it by
  // hand), not open work.
  if (progressText.trim()) for (const s of steps) if (!tracked.has(s.id) && !s.checkLine) s.status = "untracked";
  // Phase paragraphs ("**3. Notifications.** … *Checked*: …") record their own completion.
  const allPhasesDone = /every phase is done/i.test(text);
  for (const s of steps) if (s.kind === "phase" && !s.listed && (/\*Checked\*/.test(s.body) || allPhasesDone)) s.status = PENDING.test(s.body) ? "pending" : "done";
  for (const s of steps) {
    const { gate, files } = mentions(s.body);
    s.gate = gate;
    s.files = files;
    s.pendingNotes = s.status === "pending" ? (s.notes.match(/(?:Pending|pending)[^.]*\.?[^.]*/g) ?? [s.notes]).map((x) => x.trim()).slice(0, 3) : [];
    delete s.body;
    delete s.listed;
  }
  return { steps };
}

export function summarize(parsed) {
  const { steps } = parsed;
  const count = (st) => steps.filter((s) => s.status === st).length;
  const next = steps.find((s) => s.status === "open") ?? null;
  return {
    total: steps.length,
    done: count("done"),
    pending: count("pending"),
    open: count("open"),
    superseded: count("superseded"),
    untracked: steps.filter((s) => s.status === "untracked").map((s) => `${s.id} ${s.title}`),
    next: next && { id: next.id, title: next.title, line: next.line, gate: next.gate, files: next.files },
    ownerList: steps.filter((s) => s.status === "pending").map((s) => ({ id: s.id, title: s.title, notes: s.pendingNotes })),
    complete: !next,
  };
}
