/**
 * Gives the background the shared `Db`, without ever opening the database itself on Chrome.
 *
 * SINGLE-OWNER INVARIANT (whole extension): exactly one context opens the Turso file.
 *  - Chrome:  the offscreen document (src/offscreen/offscreen.ts). The MV3 service worker
 *             cannot host the WASM worker; it talks to the offscreen doc through createDbClient,
 *             queueing requests until the document exists and answers.
 *  - Firefox: this background page owns it (no offscreen API). Popup/dashboard reach it via
 *             the same message envelope, handled in background/index.ts.
 */
import { createDbClient, type DbRequest, type DbResponse } from '../core/db/client';
import type { Db } from '../core/db/db-worker';
import { wrapDb } from '../core/db/messages';

declare const __TARGET__: 'chrome' | 'firefox' | 'test';

const OFFSCREEN_URL = 'offscreen.html';

async function ensureOffscreenDocument(): Promise<void> {
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS' as chrome.offscreen.Reason],
      justification: 'Hosts the local Turso/SQLite database, which needs a Web Worker with OPFS access.',
    });
  } catch (e) {
    // A previous service-worker life (or racing startup) already created it: that is fine.
    if (!/single offscreen document|already exists/i.test(String((e as Error)?.message ?? e))) throw e;
  }
}

async function chromeTransport(req: DbRequest): Promise<DbResponse> {
  const res = (await chrome.runtime.sendMessage(wrapDb(req))) as DbResponse | undefined;
  if (!res) throw new Error('no response from database host');
  return res;
}

export interface DbAccess {
  db: Db;
  /** Firefox only: handles incoming db messages from other extension pages. */
  handle?: (req: DbRequest) => Promise<DbResponse>;
}

export async function createDbAccess(): Promise<DbAccess> {
  if (__TARGET__ === 'firefox') {
    const { openOwnerDb } = await import('./firefox-owner');
    const { handle } = await openOwnerDb();
    return { db: createDbClient({ ready: async () => {}, transport: async (r) => handle(r) }), handle };
  }
  return {
    db: createDbClient({
      transport: chromeTransport,
      ready: async () => {
        await ensureOffscreenDocument();
        // The offscreen doc answers ping only once its database is open and migrated.
        const res = await chromeTransport({ type: 'ping' });
        if (!res.ok) throw new Error(res.error);
      },
    }),
  };
}
