// The seed page for scripts/two-device/upgrade.mjs: runs inside an old hybrid build's web screen
// and writes, with the web app's own Dexie database (src/lib/db.ts), everything the web screens
// could have left only on that device. The harness then installs the new build over it in place.
import { db } from "../../src/lib/db";

declare global { interface Window { padsyncSeed: (plan: SeedPlan) => Promise<unknown> } }

export interface SeedPlan {
  /** A notebook the old build's native store already has, with a newer stamp than the web's copy. */
  nativeNewerId: string;
  pdfBytes: number;
}

const row = (id: string, hlc: string, extra: Record<string, unknown> = {}) => ({
  id, kind: "notebook", notebookId: id, parentId: "", data: { title: `web ${id}` }, hlc, deleted: 0, dirty: 1, ...extra,
});

window.padsyncSeed = async (plan: SeedPlan) => {
  await db.open();
  await db.entities.bulkPut([
    row("up-web-only", "1766000000000-0001-web.aaaa") as never,
    row("up-synced", "1766000000000-0002-web.aaaa", { dirty: 0 }) as never,
    row("up-tombstone", "1766000000000-0003-web.aaaa", { deleted: 1 }) as never,
    row("up-bad-stamp", "not-a-stamp") as never,
    // Older than the native store's copy: the native one stays.
    row(plan.nativeNewerId, "1700000000000-0000-web.aaaa", { data: { title: "older web copy" } }) as never,
    { id: "up-stroke", kind: "stroke", notebookId: "up-web-only", parentId: "up-section", data: { points: [1, 2, 3] }, hlc: "1766000000000-0004-web.aaaa", deleted: 0, dirty: 1 } as never,
  ]);
  await db.events.bulkPut([
    { id: "up-ev-unsent", notebookId: "up-web-only", sectionId: null, type: "rename", t: 1766000000000, device: "web", data: {}, synced: 0 } as never,
    { id: "up-ev-sent", notebookId: "up-web-only", sectionId: null, type: "rename", t: 1766000000001, device: "web", data: {}, synced: 1 } as never,
  ]);
  await db.revisions.bulkPut([
    { entityId: "up-stroke", kind: "stroke", notebookId: "up-web-only", parentId: "up-section", data: { points: [1] }, hlc: "1765000000000-0001-web.aaaa", deleted: 0, savedAt: 1765000000100 },
    { entityId: "up-stroke", kind: "stroke", notebookId: "up-web-only", parentId: "up-section", data: { points: [1, 2] }, hlc: "1765500000000-0001-web.aaaa", deleted: 0, savedAt: 1765500000100 },
  ]);
  const ask = (id: string) => ({ clientRequestId: id, notebookId: "up-web-only", sectionId: "up-section", threadId: null, threadClientId: `thread-${id}`, agent: "claude", question: `Q ${id}?`, files: [], createdAt: 1, status: "queued" });
  await db.meta.bulkPut([
    { key: "ask-outbox:up-ask-1", value: ask("up-ask-1") },
    { key: "ask-outbox:up-ask-2", value: ask("up-ask-2") },
    { key: "cursor", value: 4242 },
  ]);
  // A Local only PDF: its bytes are only here.
  const bytes = new Uint8Array(plan.pdfBytes);
  bytes.set(new TextEncoder().encode("%PDF-1.4 upgrade "));
  for (let i = 17; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  await db.meta.put({ key: "pdf-bytes:local-upgrade", value: new Blob([bytes], { type: "application/pdf" }) });
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  localStorage.setItem("padsync.conceptCards.job.up-job", JSON.stringify({ id: "up-job", notebookId: "up-web-only" }));
  // A guest notebook: never to reach the account's store.
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("padsync-guest", 60);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore("entities", { keyPath: "id" }).createIndex("dirty", "dirty");
    };
    req.onsuccess = () => {
      const tx = req.result.transaction("entities", "readwrite");
      tx.objectStore("entities").put(row("up-guest", "1766000000000-0009-web.aaaa"));
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
  db.close();
  return { ok: true, sha256: sha, version: db.verno };
};
