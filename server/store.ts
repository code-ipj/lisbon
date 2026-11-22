import { access, constants, open, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import * as q from '../src/core/db/queries';
import { migrate } from '../src/core/db/schema';
import type { Store } from '../src/core/store/types';
import { loadConfig, saveConfig } from './config';
import { openNodeDb, type NodeDb } from './db';

export interface ServerStore extends Store {
  getDbPath(): string;
  setDbPath(path: string): Promise<void>;
}

const SQLITE_MAGIC = 'SQLite format 3\0';

async function validateNewPath(path: string): Promise<void> {
  if (!isAbsolute(path)) throw new Error('Path must be absolute');
  if (!basename(path).endsWith('.db')) throw new Error('File name must end in .db');
  let dirStat;
  try {
    dirStat = await stat(dirname(path));
  } catch {
    throw new Error('Parent directory does not exist');
  }
  if (!dirStat.isDirectory()) throw new Error('Parent is not a directory');
  try {
    await access(dirname(path), constants.W_OK);
  } catch {
    throw new Error('Parent directory is not writable');
  }
  let st;
  try {
    st = await stat(path);
  } catch {
    return; // does not exist yet: will be created
  }
  if (!st.isFile()) throw new Error('Path is not a file');
  if (st.size === 0) return;
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    if (bytesRead < 16 || buf.toString('latin1') !== SQLITE_MAGIC) throw new Error('Existing file is not a Turso/SQLite database');
  } finally {
    await fh.close();
  }
}

export async function createStore(opts: { configDir: string }): Promise<ServerStore> {
  const cfg = await loadConfig(opts.configDir);
  let dbPath = cfg.dbPath;
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dirname(dbPath), { recursive: true });
  let db: NodeDb = await openNodeDb(dbPath);
  await migrate(db);

  // Single promise queue: every operation, including path switches, runs one at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn, fn);
    tail = p.catch(() => undefined);
    return p;
  };

  return {
    insertSession: (s) => run(() => q.insertSession(db, s)),
    closeSession: (id, endTs) => run(() => q.closeSession(db, id, endTs)),
    sessionsInRange: (from, to) => run(() => q.sessionsInRange(db, from, to)),
    insertReminder: (r) => run(() => q.insertReminder(db, r)),
    completeReminder: (id, achieved, focusedMs, endedTs) =>
      run(() => q.completeReminder(db, id, achieved, focusedMs, endedTs)),
    listReminders: () => run(() => q.listReminders(db)),
    openSessions: (clientId) => run(() => q.openSessions(db, clientId)),
    openReminders: (clientId) => run(() => q.openReminders(db, clientId)),
    getDbPath: () => dbPath,
    setDbPath: (path) =>
      run(async () => {
        await validateNewPath(path);
        if (path === dbPath) return;
        const next = await openNodeDb(path);
        try {
          await migrate(next);
        } catch (e) {
          await next.close().catch(() => undefined);
          throw e;
        }
        const old = db;
        db = next;
        dbPath = path;
        await old.close().catch(() => undefined);
        await saveConfig(opts.configDir, { ...(await loadConfig(opts.configDir)), dbPath: path });
      }),
  };
}
