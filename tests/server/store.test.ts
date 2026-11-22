import { mkdtemp, writeFile, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { openDb, type Db } from '../../src/core/db/db-worker';
import { migrate } from '../../src/core/db/schema';
import { insertReminder, insertSession, openReminders, openSessions } from '../../src/core/db/queries';
import { saveConfig, loadConfig } from '../../server/config';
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
    expect(await openSessions(db)).toHaveLength(1);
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
    await store.setDbPath(dbPath);
    expect(await store.openSessions('a')).toHaveLength(1);
    await store.setDbPath(next);
    expect(await store.openSessions('a')).toHaveLength(1);
  });

  it('operations queued during a switch land on a consistent db', async () => {
    const { store, root } = await setup();
    const next = join(root, 'three.db');
    const before = store.insertSession(sess({ clientId: 'a' }));
    const sw = store.setDbPath(next);
    const after = store.insertSession(sess({ clientId: 'a' }));
    await Promise.all([before, sw, after]);
    expect(await store.openSessions('a')).toHaveLength(1);
  });
});
