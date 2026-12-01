import 'server-only';
import { after } from 'next/server';
import { allowedLogin, createSyncServerToken } from './auth';

// Notebook sync lives in a Cloudflare Durable Object (worker/), not Postgres, once SYNC_WORKER_URL
// names it (https://sync.siew.dev) and SYNC_SECRET is shared with it. Vercel only issues socket
// tickets and forwards the odd HTTP sync from a client that has no socket.

export function syncWorkerUrl(): string | null {
  return (process.env.SYNC_SECRET && process.env.SYNC_WORKER_URL?.replace(/\/+$/, '')) || null;
}

/**
 * Tells the Mac bridge a job is waiting, through its socket to the sync room, so it claims it at
 * once instead of at its next poll. Runs after the response; a failure only costs that poll.
 */
export function wakeBridge() {
  if (!syncWorkerUrl()) return;
  const send = () => callSyncWorker('/internal/jobs', allowedLogin(), '{}').then(r => r.body?.cancel()).catch(e => console.warn('bridge wake failed', e));
  try { after(send); } catch { void send(); /* outside a request (tests, scripts) */ }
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
