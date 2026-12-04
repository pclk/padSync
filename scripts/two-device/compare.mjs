// The three-store comparator for the native harness (FT-001): the iPad's SQLite, the Mac's
// IndexedDB and the Worker's room, normalised row by row. Pure, so tests/three-store-compare.test.ts
// checks it on any platform.

/** Lower-case six-digit hex, or the input when it isn't a colour. */
export function normColor(c) {
  if (typeof c !== "string") return c;
  const s = c.trim().toLowerCase();
  const m = s.match(/^#([0-9a-f]{3})$/);
  if (m) return "#" + [...m[1]].map((x) => x + x).join("");
  return /^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(s) ? s.slice(0, 7) : s;
}

/** A row as the comparator sees it, whatever store it came from. */
export function normRow(r) {
  return {
    id: r.id,
    kind: r.kind,
    notebookId: r.notebookId,
    parentId: r.parentId ?? "",
    deleted: r.deleted === true || r.deleted === 1,
    hlc: r.hlc ?? "",
    data: r.data ?? null,
  };
}

/** A stroke's points as [x, y] pairs (pts holds six numbers a sample: x, y, pressure, …). */
export function strokeXY(data) {
  const pts = Array.isArray(data?.pts) ? data.pts : [];
  const out = [];
  for (let i = 0; i + 1 < pts.length; i += 6) out.push([pts[i], pts[i + 1]]);
  return out;
}

export function bbox(xy) {
  if (!xy.length) return null;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of xy) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0, y0, x1, y1];
}

const close = (a, b, tol) => Math.abs(a - b) <= tol;

/**
 * The first field on which two normalised rows differ, or null. Strokes compare their tool,
 * colour, size (to 0.01) and geometry (bounding box and every point to 0.5 px) rather than the raw
 * JSON, which each runtime may round or extend (`pk`) differently.
 */
export function rowDiff(a, b, { hlc = true } = {}) {
  for (const f of ["kind", "notebookId", "parentId", "deleted"]) if (a[f] !== b[f]) return f;
  if (hlc && a.hlc !== b.hlc) return "hlc";
  if (a.kind === "stroke" && !a.deleted) {
    const da = a.data ?? {}, db = b.data ?? {};
    if ((da.tool ?? "pen") !== (db.tool ?? "pen")) return "data.tool";
    if (normColor(da.color) !== normColor(db.color)) return "data.color";
    if (!close(Number(da.size ?? 0), Number(db.size ?? 0), 1e-2)) return "data.size";
    const pa = strokeXY(da), pb = strokeXY(db);
    if (pa.length !== pb.length) return "data.pts.length";
    const ba = bbox(pa), bb = bbox(pb);
    if (ba && bb && ba.some((v, i) => !close(v, bb[i], 0.5))) return "data.pts.bbox";
    for (let i = 0; i < pa.length; i++) if (!close(pa[i][0], pb[i][0], 0.5) || !close(pa[i][1], pb[i][1], 0.5)) return `data.pts[${i}]`;
    return null;
  }
  if (a.kind !== "stroke" && a.kind !== "presence" && JSON.stringify(sortKeys(a.data)) !== JSON.stringify(sortKeys(b.data))) return "data";
  return null;
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

/**
 * Compares the stores' rows for one notebook. `stores` maps a store's name to its rows. Presence
 * (each device's own place) is left out unless `kinds` asks for it. Returns `{ ok, firstMismatch,
 * summary }`; firstMismatch is `{ id, field, <store>: value… }` for the first row (by id) that is
 * missing from a store or differs, with each store's value of that field.
 */
export function compareStores(stores, { kinds, hlc = true } = {}) {
  const names = Object.keys(stores);
  const byStore = Object.fromEntries(names.map((n) => [n, new Map(stores[n]
    .map(normRow)
    .filter((r) => (kinds ? kinds.includes(r.kind) : r.kind !== "presence"))
    .map((r) => [r.id, r]))]));
  const ids = [...new Set(names.flatMap((n) => [...byStore[n].keys()]))].sort();
  const summary = Object.fromEntries(names.map((n) => [n, byStore[n].size]));
  for (const id of ids) {
    const missing = names.filter((n) => !byStore[n].has(id));
    if (missing.length) {
      return { ok: false, summary, firstMismatch: { id, field: "missing", ...Object.fromEntries(names.map((n) => [n, byStore[n].has(id) ? "present" : "missing"])) } };
    }
    const [first, ...rest] = names;
    for (const other of rest) {
      const field = rowDiff(byStore[first].get(id), byStore[other].get(id), { hlc });
      if (field) {
        const pick = (r) => (field.startsWith("data") ? (field === "data" ? r.data : pickData(r.data, field)) : r[field]);
        return { ok: false, summary, firstMismatch: { id, field, ...Object.fromEntries(names.map((n) => [n, pick(byStore[n].get(id))])) } };
      }
    }
  }
  return { ok: true, summary, firstMismatch: null };
}

function pickData(data, field) {
  if (field === "data.color") return normColor(data?.color);
  if (field.startsWith("data.pts")) return bbox(strokeXY(data));
  return data?.[field.slice(5)];
}
