// A real PDF in the local Worker's storage, as the import puts it there: for checks that open one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BASE, sessionToken } from "./devices.mjs";

const cookie = () => "padsync_session=" + sessionToken();

/** A one-page PDF saying `text`, with a correct cross-reference table. */
export function pdf(text) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 36 Tf 72 700 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export async function api(path, init = {}) {
  const res = await fetch(BASE + path, { ...init, headers: { "content-type": "application/json", cookie: cookie(), ...(init.headers ?? {}) } });
  const body = await res.json().catch(() => null);
  assert.ok(res.ok, `${path} ${res.status} ${JSON.stringify(body)}`);
  return body;
}

/** Uploads a PDF as the import does: create, its parts, complete. Returns its document id. */
export async function upload(bytes, name, notebookId, { source = false } = {}) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const made = await api("/api/pdfs", { method: "POST", body: JSON.stringify({ action: "create", notebookId, name, size: bytes.length, pageCount: 1, sha256, ...(source ? { id: "source-" + sha256 } : {}) }) });
  for (const url of made.urls) {
    const res = await fetch(new URL(url, BASE), { method: "PUT", body: bytes });
    assert.ok(res.ok, `part ${res.status}`);
  }
  await api("/api/pdfs", { method: "POST", body: JSON.stringify({ action: "complete", id: made.id }) });
  return made.id;
}

