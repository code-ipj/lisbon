import { mkdtemp, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { openDb } from '../../src/core/db/db';
import { saveConfig } from '../../server/config';
import { createStore } from '../../server/store';

const TOKEN = 'ef'.repeat(32);
const mode = async (p: string) => (await stat(p)).mode & 0o777;
let prevUmask: number;
let root: string;

beforeEach(async () => {
  prevUmask = process.umask(0o002);
  root = await mkdtemp(join(tmpdir(), 'lisbon-files-'));
});
afterEach(() => {
  process.umask(prevUmask);
});

describe('database file permissions (I4)', () => {
  it('a new data dir is 0700 and the db and its side files 0600, even with umask 0002', async () => {
    const cfg = join(root, 'cfg');
    const dataDir = join(root, 'data', 'lisbon');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(dataDir, 'l.db') });
    const store = await createStore({ configDir: cfg });
    await store.insertSession({ url: 'https://a', domain: 'a', title: 't', startTs: 1, endTs: null, clientId: 'c' });
    expect(await mode(dataDir)).toBe(0o700);
    const files = (await readdir(dataDir)).filter((f) => f.startsWith('l.db'));
    expect(files).toContain('l.db');
    for (const f of files) expect(await mode(join(dataDir, f)), f).toBe(0o600);
    await store.close();
  });

  it('a database the server switches to is 0600 too', async () => {
    const cfg = join(root, 'cfg');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(root, 'a.db') });
    const store = await createStore({ configDir: cfg });
    await store.setDbPath(join(root, 'b.db'));
    await store.insertSession({ url: 'https://a', domain: 'a', title: 't', startTs: 1, endTs: null, clientId: 'c' });
    for (const f of (await readdir(root)).filter((x) => x.startsWith('b.db'))) expect(await mode(join(root, f)), f).toBe(0o600);
    await store.close();
  });
});

describe('switching to an existing foreign database (M7)', () => {
  it('a .db with tables but no Lisbon schema is refused and left alone', async () => {
    const cfg = join(root, 'cfg');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(root, 'a.db') });
    const store = await createStore({ configDir: cfg });
    const foreign = join(root, 'other.db');
    const f = await openDb({ path: foreign, connect });
    await f.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
    await f.exec("INSERT INTO notes (body) VALUES ('keep me')");
    await f.close();
    await expect(store.setDbPath(foreign)).rejects.toThrow(/not a Lisbon database/);
    expect(store.getDbPath()).toBe(join(root, 'a.db'));
    const again = await openDb({ path: foreign, connect });
    const tables = await again.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name");
    expect(tables.map((t) => t.name)).toEqual(['notes']);
    await again.close();
    await store.close();
  });

  it('an existing empty SQLite file (no tables) is accepted', async () => {
    const cfg = join(root, 'cfg');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(root, 'a.db') });
    const store = await createStore({ configDir: cfg });
    const empty = join(root, 'empty.db');
    const e = await openDb({ path: empty, connect });
    await e.exec('CREATE TABLE t (x)');
    await e.exec('DROP TABLE t');
    await e.close();
    await store.setDbPath(empty);
    expect(store.getDbPath()).toBe(empty);
    await store.close();
  });
});

describe('filesystems without Unix permissions (vfat, exFAT, CIFS)', () => {
  it('chmod refusals are a warning: startup and a path switch still work', async () => {
    const { vi } = await import('vitest');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cfg = join(root, 'cfg');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(root, 'a.db') });
    const codes = ['EPERM', 'ENOTSUP', 'EROFS', 'EACCES'];
    let i = 0;
    const chmod = async () => {
      throw Object.assign(new Error('operation not permitted'), { code: codes[i++ % codes.length] });
    };
    const store = await createStore({ configDir: cfg, chmod });
    await store.setDbPath(join(root, 'b.db'));
    expect(store.getDbPath()).toBe(join(root, 'b.db'));
    await store.insertSession({ url: 'https://a', domain: 'a', title: 't', startTs: 1, endTs: null, clientId: 'c' });
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    warn.mockRestore();
    await store.close();
  });

  it('other chmod errors still fail', async () => {
    const cfg = join(root, 'cfg');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(root, 'a.db') });
    const chmod = async () => {
      throw Object.assign(new Error('io'), { code: 'EIO' });
    };
    await expect(createStore({ configDir: cfg, chmod })).rejects.toThrow('io');
  });
});

describe('switching to an older Lisbon database', () => {
  it('a file with only the original sessions/reminders tables is accepted and migrated', async () => {
    const cfg = join(root, 'cfg');
    await saveConfig(cfg, { token: TOKEN, port: 27183, dbPath: join(root, 'a.db') });
    const store = await createStore({ configDir: cfg });
    const old = join(root, 'old.db');
    const o = await openDb({ path: old, connect });
    await o.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, domain TEXT NOT NULL, title TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER)');
    await o.exec('CREATE TABLE reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, target_url TEXT NOT NULL, goal_ms INTEGER NOT NULL, away_ms INTEGER NOT NULL, created_ts INTEGER NOT NULL, ended_ts INTEGER, focused_ms INTEGER NOT NULL DEFAULT 0, achieved INTEGER)');
    await o.exec("INSERT INTO sessions (url, domain, title, start_ts, end_ts) VALUES ('https://old', 'old', 'Old', 5, 9)");
    await o.close();
    await store.setDbPath(old);
    expect(store.getDbId()).toMatch(/^[0-9a-f-]{36}$/);
    expect((await store.sessionsInRange(0, 100)).map((s) => s.url)).toEqual(['https://old']);
    const id = await store.insertSession({ url: 'https://n', domain: 'n', title: 'N', startTs: 50, endTs: null, clientId: 'c', requestId: 'r1' });
    expect(await store.insertSession({ url: 'https://n', domain: 'n', title: 'N', startTs: 50, endTs: null, clientId: 'c', requestId: 'r1' })).toBe(id);
    expect(await store.openSessions('c')).toEqual([{ id, startTs: 50 }]);
    await store.close();
  });
});
