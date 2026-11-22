/**
 * Chrome DB host. SINGLE-OWNER INVARIANT: this offscreen document is the only context in
 * the Chrome build that opens the Turso database (OPFS locks the file to one worker).
 * The service worker, popup and dashboard reach it through the message API in
 * core/db/client.ts. Only messages tagged target:'lisbon-db' are answered here.
 */
import { openDb } from '../core/db/db-worker';
import { migrate } from '../core/db/schema';
import { createDbHandler } from '../core/db/owner';
import { isDbMessage } from '../core/db/messages';

const handlerP = (async () => {
  const db = await openDb();
  await migrate(db);
  return createDbHandler(db);
})();
// Surface open failures to the console once; requests then receive ok:false.
handlerP.catch((e) => console.error('[lisbon] database failed to open', e));

// Registered synchronously so a message sent right after document creation is not missed.
chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !isDbMessage(msg)) return false;
  handlerP
    .then((handle) => handle(msg.req))
    .catch((e) => ({ ok: false as const, error: String(e instanceof Error ? e.message : e) }))
    .then(sendResponse);
  return true; // async response
});
