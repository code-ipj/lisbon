// Firefox build only: the background page is the single DB owner (see db-access.ts).
import { openDb } from '../core/db/db-worker';
import { migrate } from '../core/db/schema';
import { createDbHandler } from '../core/db/owner';

export async function openOwnerDb() {
  const db = await openDb();
  await migrate(db);
  return { db, handle: createDbHandler(db) };
}
