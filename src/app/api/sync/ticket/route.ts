import type { NextRequest } from 'next/server';
import { createSyncTicket } from '@/server/auth';
import { requireLogin } from '@/server/guard';
import { syncWorkerUrl } from '@/server/sync-worker';

// The browser's way into its sync socket (src/lib/sync-socket.ts). Checks the session cookie only,
// with no database call. `enabled: false` means this deployment still syncs through Postgres.
export async function POST(req: NextRequest) {
  const auth = requireLogin(req);
  if (auth instanceof Response) return auth;
  const headers = { 'Cache-Control': 'no-store' };
  const base = syncWorkerUrl();
  if (!base) return Response.json({ enabled: false }, { headers });
  return Response.json({ enabled: true, url: `${base.replace(/^http/, 'ws')}/ws`, ticket: createSyncTicket(auth.login) }, { headers });
}
