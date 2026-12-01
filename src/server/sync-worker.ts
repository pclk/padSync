import 'server-only';
import { createSyncServerToken } from './auth';

// Notebook sync lives in a Cloudflare Durable Object (worker/), not Postgres, once SYNC_WORKER_URL
// names it (https://sync.siew.dev) and SYNC_SECRET is shared with it. Vercel only issues socket
// tickets and forwards the odd HTTP sync from a client that has no socket.

export function syncWorkerUrl(): string | null {
  return (process.env.SYNC_SECRET && process.env.SYNC_WORKER_URL?.replace(/\/+$/, '')) || null;
}

/** A call into the user's sync room, signed as that user with a token only this server can mint. */
export async function callSyncWorker(path: string, login: string, body: string) {
  const base = syncWorkerUrl();
  if (!base) throw new Error('SYNC_WORKER_URL is not set');
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Session ${createSyncServerToken(login)}`, 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15000),
    cache: 'no-store',
  });
}
