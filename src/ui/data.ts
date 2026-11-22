/** UI-side access to the single DB owner (via messages) and the background (reminder control). */
import { createDbClient, type DbRequest, type DbResponse } from '../core/db/client';
import type { Db } from '../core/db/db-worker';
import { wrapDb } from '../core/db/messages';
import { BG_MESSAGE_TARGET, type BgRequest, type BgResponse } from '../background/api';

export async function sendBg(req: Omit<BgRequest, 'target'>): Promise<BgResponse> {
  const res = (await chrome.runtime.sendMessage({ ...req, target: BG_MESSAGE_TARGET })) as BgResponse | undefined;
  return res ?? { ok: false, error: 'no response from background' };
}

let shared: Db | null = null;

/** One client per page. Readiness = wake the background (it creates the offscreen doc), then ping the owner. */
export function getDb(): Db {
  shared ??= createDbClient({
    transport: async (req: DbRequest) => {
      const res = (await chrome.runtime.sendMessage(wrapDb(req))) as DbResponse | undefined;
      if (!res) throw new Error('no response from database host');
      return res;
    },
    ready: async () => {
      await sendBg({ type: 'reminder:status' });
      const res = (await chrome.runtime.sendMessage(wrapDb({ type: 'ping' }))) as DbResponse | undefined;
      if (!res || !res.ok) throw new Error('database not ready');
    },
  });
  return shared;
}
