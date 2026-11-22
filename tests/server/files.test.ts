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
