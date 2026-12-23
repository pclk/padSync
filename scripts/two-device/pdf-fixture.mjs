// A real PDF in the local Worker's storage, as the import puts it there: for checks that open one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BASE, sessionToken } from "./devices.mjs";

const cookie = (login) => "padsync_session=" + sessionToken(login);
const escapePdfText = (s) => String(s).replace(/[^\x20-\x7e]/g, (c) => (c === "≤" ? "<=" : c === "≥" ? ">=" : " ")).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** A one-page PDF saying `text` (or multiple `lines`), with a correct cross-reference table. */
export function pdf(textOrLines) {
  const lines = Array.isArray(textOrLines) ? textOrLines : [textOrLines];
  const fontSize = Array.isArray(textOrLines) ? 14 : 36;
  const leading = Array.isArray(textOrLines) ? 24 : 44;
  const ops = lines.map((line, i) => `${i === 0 ? "72 720 Td" : `0 -${leading} Td`} (${escapePdfText(line)}) Tj`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 ${fontSize} Tf ${ops} ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export async function api(path, init = {}, { base = BASE, login } = {}) {
  const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", cookie: cookie(login), ...(init.headers ?? {}) } });
  const body = await res.json().catch(() => null);
  assert.ok(res.ok, `${path} ${res.status} ${JSON.stringify(body)}`);
  return body;
}

/** Uploads a PDF as the import does: create, its parts, complete. Returns its document id. */
export async function upload(bytes, name, notebookId, { source = false, base = BASE, login } = {}) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const made = await api("/api/pdfs", { method: "POST", body: JSON.stringify({ action: "create", notebookId, name, size: bytes.length, pageCount: 1, sha256, ...(source ? { id: "source-" + sha256 } : {}) }) }, { base, login });
  for (const url of made.urls) {
    const res = await fetch(new URL(url, base), { method: "PUT", body: bytes });
    assert.ok(res.ok, `part ${res.status}`);
  }
  await api("/api/pdfs", { method: "POST", body: JSON.stringify({ action: "complete", id: made.id }) }, { base, login });
  return made.id;
}
