import { access, constants, lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, normalize, resolve } from 'node:path';
import * as q from '../src/core/db/queries';
import { migrate } from '../src/core/db/schema';
import type { ImportResult, ImportRows, Store } from '../src/core/store/types';
import { loadConfig, saveConfig, type Config, type ConfigEnv } from './config';
import { openNodeDb, type NodeDb } from './db';

export interface ServerStore extends Store {
  getDbPath(): string;
  setDbPath(path: string): Promise<void>;
  /** One-time import of a browser's legacy data (transactional, idempotent per natural key). */
  importRows(rows: ImportRows, clientId: string): Promise<ImportResult>;
  close(): Promise<void>;
}

const SQLITE_MAGIC = 'SQLite format 3\0';

/** Returns the normalised absolute path if it is acceptable as a database location. */
async function validateNewPath(input: string): Promise<string> {
  if (!isAbsolute(input)) throw new Error('Path must be absolute');
  const path = resolve(normalize(input));
  if (!basename(path).endsWith('.db')) throw new Error('File name must end in .db');
  let parent: string;
  try {
    parent = await realpath(dirname(path));
    if (!(await stat(parent)).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error('Parent directory does not exist');
  }
  try {
    await access(parent, constants.W_OK);
  } catch {
    throw new Error('Parent directory is not writable');
  }
  let link;
  try {
    link = await lstat(path);
  } catch {
    return path; // does not exist yet: will be created
  }
  let st;
  try {
    st = await stat(path);
  } catch {
    throw new Error(link.isSymbolicLink() ? 'Path is a dangling symlink' : 'Path is not accessible');
  }
  if (!st.isFile()) throw new Error('Path is not a file');
  if (st.size === 0) return path;
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    if (bytesRead < 16 || buf.toString('latin1') !== SQLITE_MAGIC) throw new Error('Existing file is not a Turso/SQLite database');
  } finally {
    await fh.close();
  }
  return path;
}

export async function createStore(opts: {
  configDir: string;
  /** Config env (platform, home, dbDefault); defaults to the process environment. */
  env?: ConfigEnv;
  /** Injected in tests; defaults to the atomic saveConfig. */
  writeConfig?: (dir: string, cfg: Config) => Promise<void>;
}): Promise<ServerStore> {
  const cfg = await loadConfig(opts.configDir, opts.env);
  let dbPath = cfg.dbPath;
  const writeConfig = opts.writeConfig ?? saveConfig;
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
    importRows: (rows, clientId) => run(() => q.importRows(db, rows, clientId)),
    getDbPath: () => dbPath,
    close: () => run(() => db.close()),
    setDbPath: (path) =>
      run(async () => {
        const target = await validateNewPath(path);
        if (target === dbPath) return;
        const current = await loadConfig(opts.configDir, opts.env); // throws ConfigError on a corrupt file: never rewrite it
        const next = await openNodeDb(target);
        try {
          await migrate(next);
          await writeConfig(opts.configDir, { ...current, dbPath: target });
        } catch (e) {
          await next.close().catch(() => undefined);
          throw e;
        }
        const old = db;
        db = next;
        dbPath = target;
        await old.close().catch(() => undefined);
      }),
  };
}
