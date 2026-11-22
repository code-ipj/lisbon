import { mkdtemp } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { openDb } from '../../src/core/db/db';
import { saveConfig } from '../../server/config';
import { createHttpServer } from '../../server/http';
import { createStore, type ServerStore } from '../../server/store';

const TOKEN = 'cd'.repeat(32);
const sess = (o = {}) => ({ url: 'https://a.com', domain: 'a.com', title: 'A', startTs: 10, endTs: null, clientId: 'c1', ...o });
const rem = (o = {}) => ({
  targetUrl: 'https://a.com', goalMs: 1000, awayMs: 500, createdTs: 10, endedTs: null, focusedMs: 0, achieved: null, clientId: 'c1', ...o,
});

let dir: string;
let store: ServerStore;
let clock = 1000;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lisbon-switch-'));
  await saveConfig(dir, { token: TOKEN, port: 27183, dbPath: join(dir, 'a.db') });
  clock = 1000;
  store = await createStore({ configDir: dir, now: () => clock });
});

async function rawRows(path: string) {
  const db = await openDb({ path, connect });
  const s = await db.all<{ id: number; end_ts: number | null }>('SELECT id, end_ts FROM sessions ORDER BY id');
  const r = await db.all<{ id: number; ended_ts: number | null; achieved: number | null; focused_ms: number }>(
    'SELECT id, ended_ts, achieved, focused_ms FROM reminders ORDER BY id',
  );
  return { s, r };
}

describe('database switch closes live rows in the old file (I1a)', () => {
  it('open sessions and reminders of every client end at the switch time; reminders not achieved, focus kept', async () => {
    const s1 = await store.insertSession(sess());
    const s2 = await store.insertSession(sess({ clientId: 'c2', startTs: 20 }));
    const closed = await store.insertSession(sess({ startTs: 5, endTs: 7 }));
    const r1 = await store.insertReminder(rem({ focusedMs: 300 }));
    clock = 5000;
    await store.setDbPath(join(dir, 'b.db'));
    await store.close();
    const { s, r } = await rawRows(join(dir, 'a.db'));
    expect(s).toEqual([
      { id: s1, end_ts: 5000 },
      { id: s2, end_ts: 5000 },
      { id: closed, end_ts: 7 },
    ]);
    expect(r).toEqual([{ id: r1, ended_ts: 5000, achieved: 0, focused_ms: 300 }]);
  });

  it('a row that started after the switch clock still ends no earlier than it started', async () => {
    await store.insertSession(sess({ startTs: 9000 }));
    clock = 5000;
    await store.setDbPath(join(dir, 'b.db'));
    await store.close();
    const { s } = await rawRows(join(dir, 'a.db'));
    expect(s[0]!.end_ts).toBe(9000);
  });
});

describe('closes are scoped to the client (I1b)', () => {
  it('closeSession / completeReminder with another clientId change nothing; first close still wins', async () => {
    const sid = await store.insertSession(sess());
    const rid = await store.insertReminder(rem());
    await store.closeSession(sid, 50, 'other');
    await store.completeReminder(rid, true, 9, 60, 'other');
    expect(await store.openSessions('c1')).toHaveLength(1);
    expect(await store.openReminders('c1')).toHaveLength(1);
    await store.closeSession(sid, 50, 'c1');
    await store.closeSession(sid, 99, 'c1');
    await store.completeReminder(rid, true, 9, 60, 'c1');
    await store.completeReminder(rid, false, 1, 99, 'c1');
    const got = await store.sessionsInRange(0, 1000);
    expect(got[0]!.endTs).toBe(50);
    expect((await store.listReminders())[0]).toMatchObject({ achieved: true, focusedMs: 9, endedTs: 60 });
  });

  it('without a clientId the close is not scoped (old buffered entries)', async () => {
    const sid = await store.insertSession(sess());
    await store.closeSession(sid, 50);
    expect(await store.openSessions('c1')).toEqual([]);
  });
});

describe('database identity', () => {
  it('a file keeps its id across reopen; another file has another id', async () => {
    const a = store.getDbId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    await store.setDbPath(join(dir, 'b.db'));
    const b = store.getDbId();
    expect(b).not.toBe(a);
    await store.setDbPath(join(dir, 'a.db'));
    expect(store.getDbId()).toBe(a);
    await store.close();
    const again = await createStore({ configDir: dir });
    expect(again.getDbId()).toBe(a);
    await again.close();
  });
});

describe('http: db id and stale-write guard', () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    server = createHttpServer(store, { token: TOKEN, port: 0 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const rpc = (body: unknown) =>
    fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('/health and every rpc answer carry the db id', async () => {
    const h = await (await fetch(`${base}/health`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    expect(h.dbId).toBe(store.getDbId());
    const j = await (await rpc({ method: 'insertSession', args: [sess()] })).json();
    expect(j).toMatchObject({ ok: true, db: store.getDbId() });
  });

  it('a close for another db is refused with 409 and the current id; the matching db is accepted', async () => {
    const old = store.getDbId();
    await store.setDbPath(join(dir, 'b.db'));
    const sid = (await (await rpc({ method: 'insertSession', args: [sess()] })).json()).result;
    const r = await rpc({ method: 'closeSession', args: [sid, 50, 'c1'], db: old });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ ok: false, error: 'database changed', db: store.getDbId() });
    expect(await store.openSessions('c1')).toHaveLength(1);
    const rid = (await (await rpc({ method: 'insertReminder', args: [rem()] })).json()).result;
    expect((await rpc({ method: 'completeReminder', args: [rid, true, 1, 5, 'c1'], db: old })).status).toBe(409);
    expect((await rpc({ method: 'closeSession', args: [sid, 50, 'c1'], db: store.getDbId() })).status).toBe(200);
    expect((await rpc({ method: 'completeReminder', args: [rid, true, 1, null, 'c1'], db: store.getDbId() })).status).toBe(200);
    expect(await store.openSessions('c1')).toEqual([]);
    expect(await store.openReminders('c1')).toEqual([]);
  });

  it('validates the clientId and db fields', async () => {
    expect((await rpc({ method: 'closeSession', args: [1, 5, 7] })).status).toBe(400);
    expect((await rpc({ method: 'closeSession', args: [1, 5, 'c1', 'x'] })).status).toBe(400);
    expect((await rpc({ method: 'completeReminder', args: [1, true, 5, null, 'x'.repeat(200)] })).status).toBe(400);
    expect((await rpc({ method: 'closeSession', args: [1, 5], db: 5 })).status).toBe(400);
  });
});
