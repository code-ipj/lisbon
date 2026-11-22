import { connect } from '@tursodatabase/database';
import { openDb, type ConnectFn, type Db } from '../src/core/db/db-worker';

export type NodeDb = Db & { close(): Promise<void> };

/** Opens (creating if needed) a Turso database file with the native Node binding. */
export async function openNodeDb(path: string): Promise<NodeDb> {
  return openDb({ path, connect: connect as unknown as ConnectFn });
}
