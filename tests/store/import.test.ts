import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { saveConfig } from '../../server/config';
import { createHttpServer } from '../../server/http';
import { createStore, type ServerStore } from '../../server/store';
import {
  chunkRows, deleteLegacy, exportLegacy, legacyDbPresent, postImport, readLegacy, ImportError,
  LEGACY_FILES, type LegacyDir,
} from '../../src/core/store/import';
import { openLegacyDb, parseColumns, LegacyFormatError } from '../../src/core/store/legacy-sqlite';

// Schema of Lisbon 0.1.x (the legacy in-browser database).
const LEGACY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    domain TEXT NOT NULL,
    title TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions (start_ts)`,
  `CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_url TEXT NOT NULL,
    goal_ms INTEGER NOT NULL,
    away_ms INTEGER NOT NULL,
    created_ts INTEGER NOT NULL,
    ended_ts INTEGER,
    focused_ms INTEGER NOT NULL DEFAULT 0,
    achieved INTEGER
  )`,
];

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'lisbon-import-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

type Conn = Awaited<ReturnType<typeof connect>>;
async function run(c: Conn, sql: string, params: unknown[] = []) {
  const st = await c.prepare(sql);
  try {
    return await st.all(...params);
  } finally {
    await st.close?.();
  }
}

/** Builds a legacy database with Turso (same engine/format as the WASM build) and returns the file images. */
async function makeLegacy(fill: (c: Conn) => Promise<void>): Promise<{ db: Uint8Array; wal?: Uint8Array; path: string }> {
  const path = join(tmp, 'lisbon.db');
  const c = await connect(path);
  for (const s of LEGACY_SCHEMA) await c.exec(s);
  await fill(c);
  await c.close();
  const db = new Uint8Array(await readFile(path));
  let wal: Uint8Array | undefined;
  try {
    wal = new Uint8Array(await readFile(`${path}-wal`));
  } catch {
    wal = undefined;
  }
  return { db, wal, path };
}

/** Ground truth via the real engine. */
async function truth(path: string, sql: string) {
  const c = await connect(path);
  try {
    return (await run(c, sql)) as Record<string, unknown>[];
  } finally {
    await c.close();
  }
}

function fakeDir(files: Record<string, Uint8Array>): LegacyDir & { files: Record<string, Uint8Array> } {
  const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });
  return {
    files,
    async getFileHandle(name) {
      if (!(name in files)) throw notFound();
      return { getFile: async () => new Blob([files[name]!.slice() as Uint8Array<ArrayBuffer>]) };
    },
    async removeEntry(name) {
      if (!(name in files)) throw notFound();
      delete files[name];
    },
  };
}

const ins = (c: Conn, s: [string, string, string, number, number | null]) =>
  run(c, 'INSERT INTO sessions (url, domain, title, start_ts, end_ts) VALUES (?, ?, ?, ?, ?)', s);
const insR = (c: Conn, r: [string, number, number, number, number | null, number, number | null]) =>
  run(c, 'INSERT INTO reminders (target_url, goal_ms, away_ms, created_ts, ended_ts, focused_ms, achieved) VALUES (?, ?, ?, ?, ?, ?, ?)', r);

describe('legacy SQLite reader', () => {
  it('reads every row the engine sees, across interior pages, overflow pages and the WAL', async () => {
    const { db, wal, path } = await makeLegacy(async (c) => {
      for (let i = 0; i < 2500; i++) {
        const title = i % 97 === 0 ? `long ${'é'.repeat(3000 + i)}` : `Tïtle ${i} ✓`;
        await ins(c, [`https://ex.com/${i}?q=${'x'.repeat(i % 300)}`, 'ex.com', title, 1_700_000_000_000 + i * 1000, i % 50 === 0 ? null : 1_700_000_000_500 + i * 1000]);
      }
      await insR(c, ['https://a.com', 60_000, 5_000, 1_700_000_000_000, 1_700_000_100_000, 59_000, 0]);
      await insR(c, ['https://b.com', 60_000, 5_000, 1_700_000_200_000, null, 0, null]);
    });
    expect(wal && wal.length).toBeGreaterThan(0); // data really lives (partly) in the WAL
    const legacy = openLegacyDb(db, wal);
    expect(legacy.tables()).toEqual(expect.arrayContaining(['reminders', 'sessions']));
    const want = await truth(path, 'SELECT id, url, domain, title, start_ts, end_ts FROM sessions ORDER BY id');
    expect(want).toHaveLength(2500);
    expect(legacy.rows('sessions')).toEqual(want);
    const wantR = await truth(path, 'SELECT * FROM reminders ORDER BY id');
    expect(legacy.rows('reminders')).toEqual(wantR);
  });

  it('ignores a torn (uncommitted / bad checksum) tail in the WAL', async () => {
    const { db, wal, path } = await makeLegacy(async (c) => {
      for (let i = 0; i < 20; i++) await ins(c, [`https://e.com/${i}`, 'e.com', 't', i + 1, i + 2]);
    });
    const torn = new Uint8Array((wal?.length ?? 0) + 24 + 4096);
    if (wal) torn.set(wal);
    torn.fill(0xab, wal?.length ?? 0);
    expect(openLegacyDb(db, torn).rows('sessions')).toEqual(await truth(path, 'SELECT * FROM sessions ORDER BY id'));
  });

  it('reads a fully checkpointed file without a WAL', async () => {
    const { db, wal, path } = await makeLegacy(async (c) => {
      for (let i = 0; i < 300; i++) await ins(c, [`https://e.com/${i}`, 'e.com', 't'.repeat(i), i + 1, i + 2]);
      await run(c, 'PRAGMA wal_checkpoint(TRUNCATE)');
    });
    expect(wal?.length ?? 0).toBe(0);
    expect(openLegacyDb(db).rows('sessions')).toEqual(await truth(path, 'SELECT * FROM sessions ORDER BY id'));
  });

  it('reads columns added later by ALTER TABLE as null on older rows', async () => {
    const { db, wal } = await makeLegacy(async (c) => {
      await ins(c, ['https://old', 'old', 'o', 1, 2]);
      await c.exec('ALTER TABLE sessions ADD COLUMN client_id TEXT');
      await run(c, "INSERT INTO sessions (url, domain, title, start_ts, end_ts, client_id) VALUES ('https://new', 'new', 'n', 3, 4, 'x')");
    });
    const rows = openLegacyDb(db, wal).rows('sessions');
    expect(rows.map((r) => [r.url, r.client_id])).toEqual([['https://old', null], ['https://new', 'x']]);
  });

  it('rejects a file that is not a database', () => {
    expect(() => openLegacyDb(new TextEncoder().encode('hello'.repeat(50)))).toThrow(LegacyFormatError);
  });

  it('parses column lists with constraints and quoting', () => {
    expect(parseColumns('CREATE TABLE t ("a b" INTEGER PRIMARY KEY, c TEXT DEFAULT (1,2), [d] INT, PRIMARY KEY (c))')).toEqual({
      names: ['a b', 'c', 'd'], rowidAlias: 'a b',
    });
  });
});

describe('exportLegacy', () => {
  it('exports closed rows, skips open ones and counts invalid ones', async () => {
    const { db, wal } = await makeLegacy(async (c) => {
      await ins(c, ['https://a.com/1', 'a.com', 'A', 10, 20]);
      await ins(c, ['https://a.com/open', 'a.com', 'A', 30, null]);
      await ins(c, ['https://a.com/backwards', 'a.com', 'A', 50, 40]);
      await ins(c, [`https://a.com/${'u'.repeat(5000)}`, 'a.com', 'T'.repeat(5000), 60, 70]);
      await insR(c, ['https://a.com', 1000, 500, 10, 30, 900, 1]);
      await insR(c, ['https://a.com', 1000, 500, 40, 50, 100, 0]);
      await insR(c, ['https://a.com', 1000, 500, 60, null, 0, null]);
    });
    const out = exportLegacy(db, wal);
    expect(out.open).toBe(2);
    expect(out.invalid).toBe(1);
    expect(out.rows.sessions[0]).toEqual({ url: 'https://a.com/1', domain: 'a.com', title: 'A', startTs: 10, endTs: 20 });
    expect(out.rows.sessions[1]!.url).toHaveLength(4096); // clipped to the server's string limit
    expect(out.rows.sessions[1]!.title).toHaveLength(4096);
    expect(out.rows.reminders.map((r) => r.achieved)).toEqual([true, false]);
  });
});

describe('legacy files in OPFS', () => {
  it('detects, reads and deletes the legacy files', async () => {
    const { db, wal } = await makeLegacy(async (c) => {
      await ins(c, ['https://a.com', 'a.com', 'A', 1, 2]);
    });
    const dir = fakeDir({ [LEGACY_FILES[0]]: db, ...(wal ? { [LEGACY_FILES[1]]: wal } : {}), 'other.txt': new Uint8Array(1) });
    expect(await legacyDbPresent(dir)).toBe(true);
    expect((await readLegacy(dir)).rows.sessions).toHaveLength(1);
    await deleteLegacy(dir);
    expect(Object.keys(dir.files)).toEqual(['other.txt']); // only Lisbon's files are removed
    expect(await legacyDbPresent(dir)).toBe(false);
    await deleteLegacy(dir); // missing files are fine
  });

  it('is absent when there is no file or it is empty', async () => {
    expect(await legacyDbPresent(fakeDir({}))).toBe(false);
    expect(await legacyDbPresent(fakeDir({ [LEGACY_FILES[0]]: new Uint8Array() }))).toBe(false);
    await expect(readLegacy(fakeDir({}))).rejects.toThrow(/No old Lisbon database/);
  });
});

describe('chunkRows', () => {
  const s = (i: number, title = 't') => ({ url: `https://a/${i}`, domain: 'a', title, startTs: i, endTs: i + 1 });
  it('splits by row count and by size, keeping order', () => {
    const rows = { sessions: Array.from({ length: 25 }, (_, i) => s(i)), reminders: [] };
    const c = chunkRows(rows, 10);
    expect(c.map((x) => x.sessions.length)).toEqual([10, 10, 5]);
    expect(c.flatMap((x) => x.sessions)).toEqual(rows.sessions);
    const big = { sessions: Array.from({ length: 10 }, (_, i) => s(i, 'x'.repeat(4096))), reminders: [] };
    for (const x of chunkRows(big, 1000, 30_000)) expect(JSON.stringify(x).length * 3).toBeLessThan(30_000);
  });
  it('every default chunk stays under the 1 MiB body limit even with worst-case rows', () => {
    const worst = { sessions: Array.from({ length: 3000 }, (_, i) => ({ ...s(i, '😀'.repeat(2048)), url: 'é'.repeat(4096) })), reminders: [] };
    for (const x of chunkRows(worst)) {
      expect(Buffer.byteLength(JSON.stringify({ method: 'importRows', args: [x, 'c'] }))).toBeLessThan(1024 * 1024);
    }
  });
});

describe('postImport against a real server', () => {
  const TOKEN = 'cd'.repeat(32);
  let store: ServerStore;
  let server: Server;
  let url: string;
  beforeEach(async () => {
    await saveConfig(tmp, { token: TOKEN, port: 27183, dbPath: join(tmp, 'srv.db') });
    store = await createStore({ configDir: tmp });
    server = createHttpServer(store, { token: TOKEN, port: 0 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await store.close();
  });

  it('imports in chunks with progress, and a second run inserts nothing', async () => {
    const rows = {
      sessions: Array.from({ length: 2300 }, (_, i) => ({ url: `https://a/${i}`, domain: 'a', title: 't', startTs: i * 10, endTs: i * 10 + 5 })),
      reminders: [{ targetUrl: 'https://a', goalMs: 1, awayMs: 1, createdTs: 1, endedTs: 2, focusedMs: 1, achieved: true }],
    };
    const progress: number[] = [];
    const a = await postImport({ conn: { url, token: TOKEN }, clientId: 'chrome-1', rows, onProgress: (p) => progress.push(p.done) });
    expect(a).toEqual({ inserted: 2301, skipped: 0 });
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(2301);
    expect(progress.length).toBeGreaterThan(3); // several requests
    const b = await postImport({ conn: { url, token: TOKEN }, clientId: 'chrome-1', rows });
    expect(b).toEqual({ inserted: 0, skipped: 2301 });
    expect(await store.sessionsInRange(0, 1e9)).toHaveLength(2300);
    expect(await store.openSessions('chrome-1')).toEqual([]);
  });

  it('reports a wrong token and an unreachable server', async () => {
    const rows = { sessions: [{ url: 'u', domain: 'd', title: 't', startTs: 1, endTs: 2 }], reminders: [] };
    await expect(postImport({ conn: { url, token: 'nope' }, clientId: 'c', rows })).rejects.toMatchObject({ kind: 'unauthorized' });
    const dead = async () => { throw new TypeError('fetch failed'); };
    await expect(postImport({ conn: { url, token: TOKEN }, clientId: 'c', rows, fetch: dead })).rejects.toBeInstanceOf(ImportError);
    await expect(postImport({ conn: { url: 'https://evil.com', token: TOKEN }, clientId: 'c', rows })).rejects.toMatchObject({ kind: 'unconfigured' });
  });
});


// ---- hand-crafted WAL images -------------------------------------------------------------------

function walSum(data: Uint8Array, be: boolean, s0: number, s1: number): [number, number] {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < data.length; i += 8) {
    s0 = (s0 + dv.getUint32(i, !be) + s1) >>> 0;
    s1 = (s1 + dv.getUint32(i + 4, !be) + s0) >>> 0;
  }
  return [s0, s1];
}

interface WalOpts {
  be?: boolean;
  magic?: number;
  walPageSize?: number;
  salts?: [number, number];
  /** Salts written into the frames (default: the header salts). */
  frameSalts?: [number, number];
  badHeaderSum?: boolean;
  /** Flip a byte of the last frame's page after its checksum was computed. */
  corruptLast?: boolean;
}

function buildWal(pageSize: number, frames: { pgno: number; data: Uint8Array; dbSize: number }[], o: WalOpts = {}): Uint8Array {
  const be = o.be ?? false;
  const [salt1, salt2] = o.salts ?? [0x1234, 0x5678];
  const [fs1, fs2] = o.frameSalts ?? [salt1, salt2];
  const out = new Uint8Array(32 + frames.length * (24 + pageSize));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, o.magic ?? (be ? 0x377f0683 : 0x377f0682));
  dv.setUint32(4, 3007000);
  dv.setUint32(8, o.walPageSize ?? pageSize);
  dv.setUint32(12, 0);
  dv.setUint32(16, salt1);
  dv.setUint32(20, salt2);
  let [s0, s1] = walSum(out.subarray(0, 24), be, 0, 0);
  dv.setUint32(24, o.badHeaderSum ? s0 ^ 1 : s0);
  dv.setUint32(28, s1);
  frames.forEach((f, i) => {
    const off = 32 + i * (24 + pageSize);
    dv.setUint32(off, f.pgno);
    dv.setUint32(off + 4, f.dbSize);
    dv.setUint32(off + 8, fs1);
    dv.setUint32(off + 12, fs2);
    out.set(f.data, off + 24);
    [s0, s1] = walSum(out.subarray(off, off + 8), be, s0, s1);
    [s0, s1] = walSum(out.subarray(off + 24, off + 24 + pageSize), be, s0, s1);
    dv.setUint32(off + 16, s0);
    dv.setUint32(off + 20, s1);
  });
  if (o.corruptLast && frames.length) out[out.length - 1] ^= 0xff;
  return out;
}

describe('legacy SQLite reader: WAL validation', () => {
  /** base = checkpointed file; frames = the pages that turn base into `next` (one committed transaction). */
  async function fixture() {
    const path = join(tmp, 'w.db');
    const c = await connect(path);
    for (const s of LEGACY_SCHEMA) await c.exec(s);
    for (let i = 0; i < 50; i++) await ins(c, [`https://e.com/${i}`, 'e.com', 't'.repeat(i), i + 1, i + 2]);
    await run(c, 'PRAGMA wal_checkpoint(TRUNCATE)');
    const base = new Uint8Array(await readFile(path));
    for (let i = 50; i < 200; i++) await ins(c, [`https://e.com/${i}`, 'e.com', 't'.repeat(i), i + 1, i + 2]);
    await run(c, 'PRAGMA wal_checkpoint(TRUNCATE)');
    await c.close();
    const next = new Uint8Array(await readFile(path));
    const pageSize = (base[16]! << 8) | base[17]!;
    const n = next.length / pageSize;
    const frames: { pgno: number; data: Uint8Array; dbSize: number }[] = [];
    for (let p = 1; p <= n; p++) {
      const page = next.subarray((p - 1) * pageSize, p * pageSize);
      const old = base.subarray((p - 1) * pageSize, p * pageSize);
      if (old.length !== page.length || old.some((b, i) => b !== page[i])) frames.push({ pgno: p, data: page, dbSize: 0 });
    }
    frames.at(-1)!.dbSize = n;
    const baseRows = openLegacyDb(base).rows('sessions');
    const nextRows = openLegacyDb(next).rows('sessions');
    expect(baseRows).toHaveLength(50);
    expect(nextRows).toHaveLength(200);
    return { base, pageSize, frames, baseRows, nextRows };
  }

  it('applies a committed transaction from a little-endian or big-endian checksum WAL', async () => {
    const f = await fixture();
    expect(openLegacyDb(f.base, buildWal(f.pageSize, f.frames)).rows('sessions')).toEqual(f.nextRows);
    expect(openLegacyDb(f.base, buildWal(f.pageSize, f.frames, { be: true })).rows('sessions')).toEqual(f.nextRows);
  });

  it('ignores frames with stale salts left over from before a WAL reset', async () => {
    const f = await fixture();
    const wal = buildWal(f.pageSize, f.frames, { salts: [7, 8], frameSalts: [1, 2] });
    expect(openLegacyDb(f.base, wal).rows('sessions')).toEqual(f.baseRows);
  });

  it('drops a transaction whose frame has matching salts but a failing checksum', async () => {
    const f = await fixture();
    const wal = buildWal(f.pageSize, f.frames, { corruptLast: true });
    expect(openLegacyDb(f.base, wal).rows('sessions')).toEqual(f.baseRows);
  });

  it('treats a WAL shorter than its header as absent', async () => {
    const f = await fixture();
    expect(openLegacyDb(f.base, new Uint8Array(31).fill(9)).rows('sessions')).toEqual(f.baseRows);
  });

  it('rejects a WAL with a bad magic, a mismatched page size or a bad header checksum', async () => {
    const f = await fixture();
    for (const o of [{ magic: 0xdeadbeef }, { walPageSize: f.pageSize * 2 }, { badHeaderSum: true }] as WalOpts[]) {
      expect(() => openLegacyDb(f.base, buildWal(f.pageSize, f.frames, o)), JSON.stringify(o)).toThrow(LegacyFormatError);
    }
    // readLegacy surfaces it, so the UI never reaches the delete offer.
    const dir = fakeDir({ [LEGACY_FILES[0]]: f.base, [LEGACY_FILES[1]]: buildWal(f.pageSize, f.frames, { badHeaderSum: true }) });
    await expect(readLegacy(dir)).rejects.toBeInstanceOf(LegacyFormatError);
  });
});

describe('legacy SQLite reader: integers and corrupt cells', () => {
  it('reads 8-byte integers exactly and refuses ones a Number cannot hold', async () => {
    const { db, wal } = await makeLegacy(async (c) => {
      await c.exec("INSERT INTO sessions (url, domain, title, start_ts, end_ts) VALUES ('a', 'a', 'a', -9007199254740991, 9007199254740991)");
    });
    const [row] = openLegacyDb(db, wal).rows('sessions');
    expect(row!.start_ts).toBe(-9007199254740991);
    expect(row!.end_ts).toBe(9007199254740991);

    const big = await makeLegacy(async (c) => {
      await c.exec("INSERT INTO sessions (url, domain, title, start_ts, end_ts) VALUES ('a', 'a', 'a', 9223372036854775807, 1)");
    });
    expect(() => openLegacyDb(big.db, big.wal).rows('sessions')).toThrow(/too large/);
  });

  it('rejects a cell whose payload size exceeds the database', async () => {
    const path = join(tmp, 'cell.db');
    const c = await connect(path);
    await c.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    await run(c, "INSERT INTO t (v) VALUES ('hello')");
    await run(c, 'PRAGMA wal_checkpoint(TRUNCATE)');
    await c.close();
    const db = new Uint8Array(await readFile(path));
    const pageSize = (db[16]! << 8) | db[17]!;
    const root = pageSize; // table t is rooted at page 2
    expect(db[root]).toBe(0x0d);
    const cell = root + ((db[root + 8]! << 8) | db[root + 9]!);
    db.set([0x87, 0xff, 0xff, 0x7f], cell); // payload size varint of ~16 MiB
    expect(() => openLegacyDb(db).rows('t')).toThrow(/cell larger than the database/);
  });
});
