// Pure helpers for ink-repro.mjs (tested in tests/agent-skills.test.ts).

/** A recording's pen strokes in section coordinates: [{ section, points: [[x, y], …] }]. */
export function strokesFromRecording(rec, scale = 1) {
  const open = new Map();
  const out = [];
  let tool = "pen";
  for (const e of rec.events ?? []) {
    if (e.tool?.kind) tool = e.tool.kind;
    const at = (s) => [Math.round(((s.clientX - e.rect.left) / e.zoom) * scale * 100) / 100, Math.round(((s.clientY - e.rect.top) / e.zoom) * scale * 100) / 100];
    if (e.type === "pointerdown" && e.pointerType === "pen") open.set(e.pointerId, { section: e.section, tool, points: [at(e.sample)] });
    else if (e.type === "pointermove" && open.has(e.pointerId)) {
      const s = open.get(e.pointerId);
      for (const c of e.coalesced?.length ? e.coalesced : [e.sample]) s.points.push(at(c));
    } else if ((e.type === "pointerup" || e.type === "pointercancel" || e.type === "lostpointercapture") && open.has(e.pointerId)) {
      const s = open.get(e.pointerId);
      open.delete(e.pointerId);
      if (e.type === "pointerup") s.points.push(at(e.sample));
      if (s.points.length >= 2 && e.type === "pointerup") out.push(s);
    }
  }
  return out;
}

/** Stroke paths for the native scenarios (section points), plus the actions between them. */
export function scenarioSteps(name) {
  const line = (x, y, w = 60, n = 12) => Array.from({ length: n }, (_, i) => [x + (w * i) / (n - 1), y + 6 * Math.sin(i / 2)]);
  const rows = (count, y0, dy) => Array.from({ length: count }, (_, i) => ({ draw: line(80 + (i % 6) * 90, y0 + Math.floor(i / 6) * dy) }));
  if (name === "write") return rows(12, 80, 60);
  // Each stroke lower than the last, past the section's bottom so it grows while existing ink must stay put.
  if (name === "section-grow") return Array.from({ length: 10 }, (_, i) => ({ draw: line(120 + (i % 3) * 120, 300 + i * 110) }));
  if (name === "lasso-move") return [...rows(4, 120, 60), { lasso: { first: 2, dx: 40, dy: 60 } }, ...rows(2, 400, 60)];
  if (name === "erase") return [...rows(4, 120, 60), { erase: [[60, 126], [700, 126]] }, ...rows(2, 400, 60)];
  throw new Error(`unknown scenario ${name} (write, section-grow, lasso-move, erase)`);
}

/**
 * Snapshots [{ t, strokes: [{ id, bounds: [x0,y0,x1,y1] }] }] → stability violations.
 * `moved`: ids allowed to change bounds at or after the given time (lasso moves); `erased`: ids allowed to vanish.
 */
export function stabilityViolations(snaps, { moved = new Map(), erased = new Map(), tol = 0.6 } = {}) {
  const v = [];
  const last = new Map();
  const gone = new Map();
  for (const s of snaps) {
    const here = new Set();
    for (const st of s.strokes) {
      if (!st.id) continue;
      here.add(st.id);
      const prev = last.get(st.id);
      if (gone.has(st.id)) {
        if (!(erased.has(st.id) && s.t >= erased.get(st.id))) v.push({ kind: "blink", id: st.id, at: s.t, missingFor: s.t - gone.get(st.id) });
        gone.delete(st.id);
      }
      if (prev) {
        const d = Math.max(...st.bounds.map((b, i) => Math.abs(b - prev.bounds[i])));
        const allowed = moved.has(st.id) && s.t >= moved.get(st.id);
        if (d > tol && !allowed) v.push({ kind: d > 20 ? "jump" : "shift", id: st.id, at: s.t, by: Math.round(d * 100) / 100, from: prev.bounds, to: st.bounds });
      }
      last.set(st.id, { bounds: st.bounds, t: s.t });
    }
    for (const id of last.keys()) if (!here.has(id) && !gone.has(id) && !(erased.has(id) && s.t >= erased.get(id))) gone.set(id, s.t);
  }
  // Collapse repeats of the same kind on the same stroke.
  const seen = new Set();
  return v.filter((x) => { const k = `${x.kind}:${x.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Ledger rows from REGRESSIONS.md's table. */
export function parseLedger(text) {
  return text.split("\n").filter((l) => /^\|\s*[a-z0-9-]+\s*\|/.test(l) && !/^\|\s*slug\s*\|/i.test(l)).map((l) => {
    const c = l.split("|").slice(1, -1).map((x) => x.trim());
    return { slug: c[0], symptom: c[1], platform: c[2], fixture: c[3], cause: c[4], fix: c[5], status: c[6] };
  });
}
