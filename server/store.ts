import { access, chmod, constants, lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, normalize, resolve } from 'node:path';
import * as q from '../src/core/db/queries';
import { dbId as readDbId, migrate } from '../src/core/db/schema';
import type { ImportResult, ImportRows, Store } from '../src/core/store/types';
import { loadConfig, saveConfig, type Config, type ConfigEnv } from './config';
import { openNodeDb, type NodeDb } from './db';

export interface ServerStore extends Store {
  getDbPath(): string;
  /** Identity of the current database file (stored in the file, stable across restarts). */
  getDbId(): string;
  /**
   * Runs one whitelisted method atomically with respect to file switches and returns the id of the
   * file it ran on. With `expectDb`, throws DbChangedError instead when another file is current.
   */
  call(method: RpcMethod, args: unknown[], expectDb?: string): Promise<{ result: unknown; db: string }>;
  setDbPath(path: string): Promise<void>;
  /** One-time import of a browser's legacy data (transactional, idempotent per natural key). */
  importRows(rows: ImportRows, clientId: string): Promise<ImportResult>;
  close(): Promise<void>;
}

export type RpcMethod =
  | 'insertSession' | 'closeSession' | 'sessionsInRange' | 'insertReminder' | 'completeReminder'
  | 'listReminders' | 'openSessions' | 'openReminders' | 'importRows';

/** The client's view of the database is stale: the server switched files since. */
export class DbChangedError extends Error {
  constructor(readonly current: string) {
    super('database changed');
    this.name = 'DbChangedError';
  }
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

/** History is private: the database file and its side files are readable by the owner only. */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** Errors meaning "this filesystem cannot do Unix permissions" (vfat, exFAT, CIFS, read-only mounts). */
const NO_PERMS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EROFS', 'EACCES']);
const noPerms = (e: unknown): boolean => NO_PERMS.has((e as NodeJS.ErrnoException)?.code ?? '');
const permWarning = (what: string, e: unknown): void =>
  console.warn(`Lisbon server: could not make ${what} private (${(e as NodeJS.ErrnoException).code}); this filesystem may not support Unix permissions.`);

type ChmodFn = (path: string, mode: number) => Promise<void>;

/** Creates the file 0600 if it does not exist yet, so it is never briefly world-readable. */
async function precreate(path: string): Promise<void> {
  try {
    const fh = await open(path, 'a', FILE_MODE);
    await fh.close();
  } catch (e) {
    if (!noPerms(e)) throw e;
    permWarning('the database file', e); // opening the database reports any real problem
  }
}

/** chmod 0600 the database and its -wal/-shm files (whichever exist); refusals are only a warning. */
async function restrict(path: string, chmodFn: ChmodFn): Promise<void> {
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      await chmodFn(f, FILE_MODE);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      if (!noPerms(e)) throw e;
      permWarning('the database files', e);
      return;
    }
  }
}

/** Refuses a file that already holds tables but not Lisbon's (another application's database). */
async function assertLisbonOrEmpty(db: NodeDb): Promise<void> {
  const rows = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  const names = new Set(rows.map((r) => r.name));
  if (names.size > 0 && !(names.has('sessions') && names.has('reminders'))) {
    throw new Error('Existing file is not a Lisbon database (it has other tables); choose another file');
  }
}

export async function createStore(opts: {
  configDir: string;
  /** Config env (platform, home, dbDefault); defaults to the process environment. */
  env?: ConfigEnv;
  /** Injected in tests; defaults to the atomic saveConfig. */
  writeConfig?: (dir: string, cfg: Config) => Promise<void>;
  /** Clock for closing live rows on a file switch; injectable for tests. */
  now?: () => number;
  /** chmod used to make the database files private; injectable for tests. */
  chmod?: ChmodFn;
}): Promise<ServerStore> {
  const chmodFn: ChmodFn = opts.chmod ?? chmod;
  const now = opts.now ?? Date.now;
  const cfg = await loadConfig(opts.configDir, opts.env);
  let dbPath = cfg.dbPath;
  const writeConfig = opts.writeConfig ?? saveConfig;
  await mkdir(dirname(dbPath), { recursive: true, mode: DIR_MODE });
  await precreate(dbPath);
  let db: NodeDb = await openNodeDb(dbPath);
  await migrate(db);
  await restrict(dbPath, chmodFn);
  let dbId = await readDbId(db);

  // Single promise queue: every operation, including path switches, runs one at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn, fn);
    tail = p.catch(() => undefined);
    return p;
  };

  const methods: Record<RpcMethod, (...a: never[]) => Promise<unknown>> = {
    insertSession: q.insertSession, closeSession: q.closeSession, sessionsInRange: q.sessionsInRange,
    insertReminder: q.insertReminder, completeReminder: q.completeReminder, listReminders: q.listReminders,
    openSessions: q.openSessions, openReminders: q.openReminders, importRows: q.importRows,
  };

  return {
    getDbId: () => dbId,
    call: (method, args, expectDb) =>
      run(async () => {
        if (expectDb !== undefined && expectDb !== dbId) throw new DbChangedError(dbId);
        const fn = methods[method] as (...a: unknown[]) => Promise<unknown>;
        return { result: await fn(db, ...args), db: dbId };
      }),
    insertSession: (s) => run(() => q.insertSession(db, s)),
    closeSession: (id, endTs, clientId) => run(() => q.closeSession(db, id, endTs, clientId)),
    sessionsInRange: (from, to) => run(() => q.sessionsInRange(db, from, to)),
    insertReminder: (r) => run(() => q.insertReminder(db, r)),
    completeReminder: (id, achieved, focusedMs, endedTs, clientId) =>
      run(() => q.completeReminder(db, id, achieved, focusedMs, endedTs, clientId)),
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
        await precreate(target);
        const next = await openNodeDb(target);
        let nextId: string;
        try {
          await assertLisbonOrEmpty(next);
          await migrate(next);
          await restrict(target, chmodFn);
          nextId = await readDbId(next);
          await writeConfig(opts.configDir, { ...current, dbPath: target });
        } catch (e) {
          await next.close().catch(() => undefined);
          throw e;
        }
        // Rows still open here would be closed later by ids that now point into the new file:
        // end them at the switch (the browsers re-open their current session in the new file).
        try {
          await q.closeAllOpen(db, now());
        } catch (e) {
          console.error('Lisbon server: could not close open rows in the old database:', e instanceof Error ? e.message : e);
        }
        const old = db;
        db = next;
        dbPath = target;
        dbId = nextId;
        await old.close().catch(() => undefined);
      }),
  };
}
