import { mkdtemp, writeFile, stat, readFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { openDb, type Db } from '../../src/core/db/db';
import { migrate } from '../../src/core/db/schema';
import { importRows, insertReminder, insertSession, openReminders, openSessions } from '../../src/core/db/queries';
import { saveConfig, loadConfig, ConfigError } from '../../server/config';
import { createStore } from '../../server/store';

const sess = (o = {}) => ({ url: 'https://a.com', domain: 'a.com', title: 'A', startTs: 1, endTs: null, ...o });
const rem = (o = {}) => ({
  targetUrl: 'https://a.com', goalMs: 1, awayMs: 1, createdTs: 1, endedTs: null, focusedMs: 0, achieved: null, ...o,
});

describe('clientId queries', () => {
  let db: Db;
  beforeEach(async () => {
    db = await openDb({ path: ':memory:', connect });
    await migrate(db);
  });

  it('openSessions / openReminders are per client', async () => {
    const a = await insertSession(db, sess({ clientId: 'a' }));
    await insertSession(db, sess({ clientId: 'b' }));
    const ra = await insertReminder(db, rem({ clientId: 'a' }));
    await insertReminder(db, rem({ clientId: 'b' }));
    await insertReminder(db, rem({ clientId: 'a', endedTs: 5 }));
    expect((await openSessions(db, 'a')).map((s) => s.id)).toEqual([a]);
    expect((await openReminders(db, 'a')).map((r) => r.id)).toEqual([ra]);
    expect(await openSessions(db, 'zzz')).toEqual([]);
  });

  it('rows without clientId store null and are not returned for a client', async () => {
    await insertSession(db, sess());
    expect(await openSessions(db, 'a')).toEqual([]);
    expect(await db.all('SELECT id FROM sessions WHERE end_ts IS NULL')).toHaveLength(1);
  });

  it('migrate adds client_id to older tables', async () => {
    const old = await openDb({ path: ':memory:', connect });
    await old.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, domain TEXT NOT NULL, title TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER)');
    await old.exec('CREATE TABLE reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, target_url TEXT NOT NULL, goal_ms INTEGER NOT NULL, away_ms INTEGER NOT NULL, created_ts INTEGER NOT NULL, ended_ts INTEGER, focused_ms INTEGER NOT NULL DEFAULT 0, achieved INTEGER)');
    await migrate(old);
    await migrate(old);
    const id = await insertSession(old, sess({ clientId: 'a' }));
    expect((await openSessions(old, 'a'))[0].id).toBe(id);
    await insertReminder(old, rem({ clientId: 'a' }));
    expect(await openReminders(old, 'a')).toHaveLength(1);
  });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'lisbon-store-'));
  const configDir = join(root, 'cfg');
  const dbPath = join(root, 'one.db');
  const cfg = await loadConfig(configDir, { platform: 'linux', home: root });
  await saveConfig(configDir, { ...cfg, dbPath });
  return { root, configDir, dbPath, store: await createStore({ configDir }) };
}

describe('server store', () => {
  it('serialises concurrent writes', async () => {
    const { store } = await setup();
    const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => store.insertSession(sess({ startTs: i, clientId: 'a' }))));
    expect(new Set(ids).size).toBe(50);
    expect(await store.openSessions('a')).toHaveLength(50);
  });

  it('setDbPath validates', async () => {
    const { store, root, dbPath } = await setup();
    await expect(store.setDbPath('rel.db')).rejects.toThrow(/absolute/);
    await expect(store.setDbPath(join(root, 'missing', 'x.db'))).rejects.toThrow(/Parent/);
    await expect(store.setDbPath(join(root, 'x.sqlite'))).rejects.toThrow(/\.db/);
    const bad = join(root, 'bad.db');
    await writeFile(bad, 'this is not a database at all');
    await expect(store.setDbPath(bad)).rejects.toThrow(/not a Turso/);
    expect(await readFile(bad, 'utf8')).toBe('this is not a database at all');
    expect(store.getDbPath()).toBe(dbPath);
    await store.insertSession(sess({ clientId: 'a' }));
  });

  it('switching keeps the old file and uses the new one', async () => {
    const { store, root, dbPath, configDir } = await setup();
    await store.insertSession(sess({ clientId: 'a' }));
    const next = join(root, 'two.db');
    await store.setDbPath(next);
    expect(store.getDbPath()).toBe(next);
    expect(await store.openSessions('a')).toEqual([]);
    await store.insertSession(sess({ clientId: 'a', startTs: 9 }));
    expect((await stat(dbPath)).size).toBeGreaterThan(0);
    expect((await loadConfig(configDir)).dbPath).toBe(next);
    // Switching away ends the rows left open in the file being left (I1a), so nothing stays open.
    await store.setDbPath(dbPath);
    expect(await store.openSessions('a')).toEqual([]);
    expect(await store.sessionsInRange(0, Number.MAX_SAFE_INTEGER)).toHaveLength(1);
    await store.setDbPath(next);
    expect(await store.openSessions('a')).toEqual([]);
    expect(await store.sessionsInRange(0, Number.MAX_SAFE_INTEGER)).toHaveLength(1);
  });

  it('queue stays usable after a rejected setDbPath', async () => {
    const { store } = await setup();
    await expect(store.setDbPath('rel.db')).rejects.toThrow();
    await expect(store.insertSession(sess({ clientId: 'a' }))).resolves.toBeGreaterThan(0);
  });

  it('normalises the path: /x/../one.db is a no-op', async () => {
    const { store, root, dbPath } = await setup();
    await store.insertSession(sess({ clientId: 'a' }));
    await store.setDbPath(join(root, 'sub', '..', 'one.db'));
    expect(store.getDbPath()).toBe(dbPath);
    expect(await store.openSessions('a')).toHaveLength(1);
  });

  it('rejects directories, symlinks to non-db files, dangling symlinks; accepts empty files', async () => {
    const { store, root } = await setup();
    const dir = join(root, 'dir.db');
    await mkdir(dir);
    await expect(store.setDbPath(dir)).rejects.toThrow(/not a file/);
    const txt = join(root, 'plain.txt');
    await writeFile(txt, 'hello hello hello hello');
    await symlink(txt, join(root, 'link.db'));
    await expect(store.setDbPath(join(root, 'link.db'))).rejects.toThrow(/not a Turso/);
    await symlink(join(root, 'nowhere'), join(root, 'dangling.db'));
    await expect(store.setDbPath(join(root, 'dangling.db'))).rejects.toThrow(/dangling/);
    const empty = join(root, 'empty.db');
    await writeFile(empty, '');
    await store.setDbPath(empty);
    expect(store.getDbPath()).toBe(empty);
  });

  it('concurrent setDbPath calls serialize', async () => {
    const { store, root } = await setup();
    const a = join(root, 'a.db');
    const b = join(root, 'b.db');
    await Promise.all([store.setDbPath(a), store.setDbPath(b)]);
    expect(store.getDbPath()).toBe(b);
    await store.insertSession(sess({ clientId: 'x' }));
    expect(await store.openSessions('x')).toHaveLength(1);
  });

  it('config-write failure leaves path, handle and data unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lisbon-store-'));
    const configDir = join(root, 'cfg');
    const dbPath = join(root, 'one.db');
    const cfg = await loadConfig(configDir, { platform: 'linux', home: root });
    await saveConfig(configDir, { ...cfg, dbPath });
    const store = await createStore({ configDir, writeConfig: async () => { throw new Error('disk full'); } });
    await store.insertSession(sess({ clientId: 'a' }));
    await expect(store.setDbPath(join(root, 'two.db'))).rejects.toThrow(/disk full/);
    expect(store.getDbPath()).toBe(dbPath);
    expect(await store.openSessions('a')).toHaveLength(1);
    await store.insertSession(sess({ clientId: 'a' }));
    expect((await loadConfig(configDir)).dbPath).toBe(dbPath);
  });

  it('corrupt config: setDbPath fails and the file is untouched', async () => {
    const { store, root, configDir } = await setup();
    const file = join(configDir, 'config.json');
    await writeFile(file, '{ not json');
    await expect(store.setDbPath(join(root, 'two.db'))).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(file, 'utf8')).toBe('{ not json');
    expect(store.getDbPath()).toBe(join(root, 'one.db'));
  });

  it('operations queued during a switch land in the right file', async () => {
    const { store, root, dbPath } = await setup();
    const next = join(root, 'three.db');
    const before = store.insertSession(sess({ clientId: 'a', title: 'before' }));
    const sw = store.setDbPath(next);
    const after = store.insertSession(sess({ clientId: 'a', title: 'after' }));
    await Promise.all([before, sw, after]);
    await store.setDbPath(join(root, 'four.db')); // releases both earlier files
    const titles = async (f: string) => {
      const d = await openDb({ path: f, connect });
      try {
        return (await d.all<{ title: string }>('SELECT title FROM sessions')).map((r) => r.title);
      } finally {
        await d.close();
      }
    };
    expect(await titles(dbPath)).toEqual(['before']);
    expect(await titles(next)).toEqual(['after']);
  });
});

describe('idempotent inserts (requestId)', () => {
  let db: Db;
  beforeEach(async () => {
    db = await openDb({ path: ':memory:', connect });
    await migrate(db);
  });

  it('same (clientId, requestId) returns the same id and one row', async () => {
    const a = await insertSession(db, sess({ clientId: 'a', requestId: 'r-1' }));
    const b = await insertSession(db, sess({ clientId: 'a', requestId: 'r-1' }));
    expect(b).toBe(a);
    expect(await db.all('SELECT id FROM sessions WHERE end_ts IS NULL')).toHaveLength(1);
    const c = await insertSession(db, sess({ clientId: 'b', requestId: 'r-1' }));
    expect(c).not.toBe(a);
    const r1 = await insertReminder(db, rem({ clientId: 'a', requestId: 'r-1' }));
    expect(await insertReminder(db, rem({ clientId: 'a', requestId: 'r-1' }))).toBe(r1);
    expect(await openReminders(db, 'a')).toHaveLength(1);
  });

  it('inserts without requestId are never deduplicated', async () => {
    const a = await insertSession(db, sess({ clientId: 'a' }));
    const b = await insertSession(db, sess({ clientId: 'a' }));
    expect(b).not.toBe(a);
  });

  it('migrate upgrades an old-shape file (no client_id/request_id) and dedups afterwards', async () => {
    const old = await openDb({ path: ':memory:', connect });
    await old.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, domain TEXT NOT NULL, title TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER)');
    await old.exec('CREATE TABLE reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, target_url TEXT NOT NULL, goal_ms INTEGER NOT NULL, away_ms INTEGER NOT NULL, created_ts INTEGER NOT NULL, ended_ts INTEGER, focused_ms INTEGER NOT NULL DEFAULT 0, achieved INTEGER)');
    await migrate(old);
    await migrate(old);
    const a = await insertSession(old, sess({ clientId: 'a', requestId: 'x' }));
    expect(await insertSession(old, sess({ clientId: 'a', requestId: 'x' }))).toBe(a);
    const r = await insertReminder(old, rem({ clientId: 'a', requestId: 'x' }));
    expect(await insertReminder(old, rem({ clientId: 'a', requestId: 'x' }))).toBe(r);
  });
});

describe('import migration', () => {
  it('upgrades a file without the imported column and enforces the natural key only on imported rows', async () => {
    const db = await openDb({ path: ':memory:', connect });
    await db.exec(`CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, domain TEXT NOT NULL,
      title TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER, client_id TEXT, request_id TEXT)`);
    await db.exec(`CREATE TABLE reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, target_url TEXT NOT NULL, goal_ms INTEGER NOT NULL,
      away_ms INTEGER NOT NULL, created_ts INTEGER NOT NULL, ended_ts INTEGER, focused_ms INTEGER NOT NULL DEFAULT 0, achieved INTEGER,
      client_id TEXT, request_id TEXT)`);
    // Pre-existing live duplicates must not break the migration.
    await insertSession(db, sess({ clientId: 'a', endTs: 2 }));
    await insertSession(db, sess({ clientId: 'a', endTs: 2 }));
    await migrate(db);
    await migrate(db); // idempotent
    const cols = await db.all<{ name: string }>('PRAGMA table_info(reminders)');
    expect(cols.map((c) => c.name)).toContain('imported');
    const rows = { sessions: [{ url: 'https://a.com', domain: 'a.com', title: 'A', startTs: 1, endTs: 2 }], reminders: [] };
    expect(await importRows(db, rows, 'a')).toEqual({ inserted: 1, skipped: 0 });
    expect(await importRows(db, rows, 'a')).toEqual({ inserted: 0, skipped: 1 });
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(3);
  });
});
