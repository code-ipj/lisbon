import { mkdtemp, mkdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { request as nodeRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveConfig } from '../../server/config';
import { createHttpServer } from '../../server/http';
import { createStore, type ServerStore } from '../../server/store';

const TOKEN = 'ab'.repeat(32);
const EXT = 'chrome-extension://abc';
let dir: string;
let store: ServerStore;
let server: Server;
let base: string;
let port: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lisbon-http-'));
  await saveConfig(dir, { token: TOKEN, port: 27183, dbPath: join(dir, 'data', 'l.db') });
  store = await createStore({ configDir: dir });
  server = createHttpServer(store, { token: TOKEN, port: 0 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const auth = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${TOKEN}`, ...extra });
const rpc = (method: string, args: unknown[], headers: Record<string, string> = {}) =>
  fetch(`${base}/rpc`, {
    method: 'POST',
    headers: auth({ 'content-type': 'application/json', ...headers }),
    body: JSON.stringify({ method, args }),
  });
const sess = (o = {}) => ({ url: 'https://a.com', domain: 'a.com', title: 'A', startTs: 1, endTs: null, clientId: 'c1', ...o });
const rem = (o = {}) => ({
  targetUrl: 'https://a.com', goalMs: 1000, awayMs: 500, createdTs: 1, endedTs: null, focusedMs: 0, achieved: null, clientId: 'c1', ...o,
});

describe('auth and host/origin', () => {
  it('health with token returns ok, version, dbPath', async () => {
    const r = await fetch(`${base}/health`, { headers: auth() });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.ok).toBe(true);
    expect(typeof j.version).toBe('string');
    expect(j.dbPath).toBe(store.getDbPath());
  });

  it('missing or wrong token is 401 on every route', async () => {
    const routes: [string, string][] = [['GET', '/health'], ['POST', '/rpc'], ['GET', '/config'], ['POST', '/config']];
    for (const [method, path] of routes) {
      for (const headers of [{} as Record<string, string>, { authorization: 'Bearer nope' }, { authorization: `Basic ${TOKEN}` }, { authorization: `Bearer ${TOKEN}x` }]) {
        const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? '{}' : undefined });
        expect(r.status, `${method} ${path}`).toBe(401);
        expect(await r.text()).not.toContain(TOKEN);
      }
    }
  });

  it('wrong Host is 403', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = nodeRequest({ host: '127.0.0.1', port, path: '/health', headers: { host: 'evil.com', ...auth() } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('localhost:<port> Host is accepted', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = nodeRequest({ host: '127.0.0.1', port, path: '/health', headers: { host: `localhost:${port}`, ...auth() } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(200);
  });

  it('lowercase bearer scheme is accepted', async () => {
    const r = await fetch(`${base}/health`, { headers: { authorization: `bearer ${TOKEN}` } });
    expect(r.status).toBe(200);
  });

  it('Origin: null is 403', async () => {
    const r = await fetch(`${base}/health`, { headers: auth({ origin: 'null' }) });
    expect(r.status).toBe(403);
  });

  it('duplicate Host header is rejected', async () => {
    const text = await new Promise<string>((resolve) => {
      const sock = connect(port, '127.0.0.1', () => {
        sock.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.com\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
      });
      let out = '';
      sock.on('data', (d) => (out += d));
      sock.on('close', () => resolve(out));
      sock.on('error', () => resolve(out));
    });
    expect(text).toMatch(/^HTTP\/1\.1 (400|403)/);
  });

  it('every response carries Vary and no-store', async () => {
    for (const [p, h] of [['/health', {}], ['/health', auth()], ['/nope', auth()]] as [string, Record<string, string>][]) {
      const r = await fetch(`${base}${p}`, { headers: h });
      expect(r.headers.get('vary')).toContain('Origin');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    const pf = await fetch(`${base}/rpc`, { method: 'OPTIONS', headers: { origin: EXT } });
    expect(pf.headers.get('cache-control')).toBe('no-store');
  });

  it('web Origin is 403 even with a valid token', async () => {
    const r = await fetch(`${base}/health`, { headers: auth({ origin: 'https://evil.com' }) });
    expect(r.status).toBe(403);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('extension origin accepted with CORS headers; no origin accepted', async () => {
    const r = await fetch(`${base}/health`, { headers: auth({ origin: EXT }) });
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe(EXT);
    expect(r.headers.get('vary')).toContain('Origin');
    const r2 = await fetch(`${base}/health`, { headers: auth() });
    expect(r2.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('preflight from extension origin gets CORS headers without a token', async () => {
    const r = await fetch(`${base}/rpc`, { method: 'OPTIONS', headers: { origin: 'moz-extension://xyz', 'access-control-request-method': 'POST' } });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe('moz-extension://xyz');
    expect(r.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
    expect(r.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
    expect(r.headers.get('access-control-max-age')).toBe('600');
  });

  it('preflight from a web origin is 403', async () => {
    const r = await fetch(`${base}/rpc`, { method: 'OPTIONS', headers: { origin: 'https://evil.com', 'access-control-request-method': 'POST' } });
    expect(r.status).toBe(403);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('unknown route 404, wrong method 405', async () => {
    expect((await fetch(`${base}/nope`, { headers: auth() })).status).toBe(404);
    expect((await fetch(`${base}/health`, { method: 'POST', headers: auth() })).status).toBe(405);
    expect((await fetch(`${base}/rpc`, { headers: auth() })).status).toBe(405);
  });
});

describe('rpc', () => {
  it('round-trips every whitelisted method', async () => {
    const call = async (m: string, a: unknown[]) => {
      const r = await rpc(m, a);
      expect(r.status).toBe(200);
      const j = await r.json();
      expect(j.ok).toBe(true);
      return j.result;
    };
    const sid = await call('insertSession', [sess()]);
    expect(sid).toBeGreaterThan(0);
    expect(await call('openSessions', ['c1'])).toEqual([{ id: sid, startTs: 1 }]);
    await call('closeSession', [sid, 50]);
    expect(await call('openSessions', ['c1'])).toEqual([]);
    const got = await call('sessionsInRange', [0, 100]);
    expect(got).toHaveLength(1);
    expect(got[0].endTs).toBe(50);
    const rid = await call('insertReminder', [rem()]);
    expect((await call('openReminders', ['c1'])).map((x: { id: number }) => x.id)).toEqual([rid]);
    await call('completeReminder', [rid, true, 900, 77]);
    expect(await call('openReminders', ['c1'])).toEqual([]);
    const list = await call('listReminders', []);
    expect(list[0]).toMatchObject({ id: rid, achieved: true, focusedMs: 900, endedTs: 77 });
  });

  it('unknown method is 400', async () => {
    for (const m of ['drop', 'constructor', '__proto__', 'getDbPath', 'setDbPath']) {
      const r = await rpc(m, []);
      expect(r.status).toBe(400);
      expect((await r.json()).ok).toBe(false);
    }
  });

  it('invalid args are 400 with a generic error for every method', async () => {
    const bad: [string, unknown[]][] = [
      ['insertSession', []],
      ['insertSession', [{ ...sess(), url: 5 }]],
      ['insertSession', [{ ...sess(), url: 'x'.repeat(4097) }]],
      ['insertSession', [{ ...sess(), title: 'x'.repeat(4097) }]],
      ['insertSession', [{ ...sess(), startTs: Number.NaN }]],
      ['insertSession', [{ ...sess(), startTs: '1' }]],
      ['insertSession', [{ ...sess(), clientId: '' }]],
      ['insertSession', [{ ...sess(), clientId: 'c'.repeat(129) }]],
      ['insertSession', [{ ...sess(), endTs: 'x' }]],
      ['closeSession', [0, 5]],
      ['closeSession', [1.5, 5]],
      ['closeSession', [1]],
      ['closeSession', [1, 'x']],
      ['sessionsInRange', [10, 5]],
      ['sessionsInRange', ['a', 5]],
      ['sessionsInRange', [1, null]],
      ['insertReminder', [{ ...rem(), goalMs: 'x' }]],
      ['insertReminder', [{ ...rem(), achieved: 'yes' }]],
      ['insertReminder', [{ ...rem(), targetUrl: 'x'.repeat(4097) }]],
      ['insertReminder', [null]],
      ['completeReminder', [-1, true, 1]],
      ['completeReminder', [1, 'true', 1]],
      ['completeReminder', [1, true, Infinity]],
      ['completeReminder', [1, true, 1, 'x']],
      ['listReminders', [1]],
      ['openSessions', []],
      ['openSessions', ['']],
      ['openSessions', [5]],
      ['openReminders', ['c'.repeat(129)]],
    ];
    for (const [m, a] of bad) {
      const r = await rpc(m, a);
      expect(r.status, `${m} ${JSON.stringify(a)}`).toBe(400);
      expect(await r.json()).toEqual({ ok: false, error: 'invalid arguments' });
    }
    // args not an array / body not an object
    const r = await fetch(`${base}/rpc`, { method: 'POST', headers: auth({ 'content-type': 'application/json' }), body: JSON.stringify({ method: 'listReminders', args: 'x' }) });
    expect(r.status).toBe(400);
    const r2 = await fetch(`${base}/rpc`, { method: 'POST', headers: auth({ 'content-type': 'application/json' }), body: '{not json' });
    expect(r2.status).toBe(400);
  });

  it('1 MiB+1 raw body gets a 413 via node http', async () => {
    const status = await new Promise<number | string>((resolve) => {
      const req = nodeRequest({ host: '127.0.0.1', port, path: '/rpc', method: 'POST', headers: auth({ 'content-type': 'application/json' }) }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => resolve('reset'));
      req.end(Buffer.alloc(1024 * 1024 + 1, 0x20));
    });
    expect(status).toBe(413);
  });

  it('chunked oversize body (no Content-Length) is 413', async () => {
    const status = await new Promise<number | string>((resolve) => {
      const req = nodeRequest({ host: '127.0.0.1', port, path: '/rpc', method: 'POST', headers: auth({ 'content-type': 'application/json', 'transfer-encoding': 'chunked' }) }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => resolve('reset'));
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      for (let i = 0; i < 17; i++) req.write(chunk);
      req.end();
    });
    expect(status).toBe(413);
  });

  it('completeReminder with a null 4th arg succeeds and defaults endedTs', async () => {
    const rid = (await (await rpc('insertReminder', [rem()])).json()).result;
    const r = await rpc('completeReminder', [rid, true, 5, null]);
    expect(r.status).toBe(200);
    const list = (await (await rpc('listReminders', [])).json()).result;
    expect(list[0].endedTs).toBeGreaterThan(1_000_000);
  });

  it('1e300 id and other unsafe values are 400', async () => {
    expect((await rpc('closeSession', [1e300, 5])).status).toBe(400);
    expect((await rpc('insertReminder', [rem({ goalMs: 0 })])).status).toBe(400);
    expect((await rpc('insertSession', [sess({ startTs: -1 })])).status).toBe(400);
  });

  it('non-JSON content type is 415', async () => {
    const r = await fetch(`${base}/rpc`, { method: 'POST', headers: auth({ 'content-type': 'text/plain' }), body: '{}' });
    expect(r.status).toBe(415);
  });

  it('internal store errors are 500 with a generic message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s2 = createHttpServer({ ...store, call: () => Promise.reject(new Error('secret internals /home/x')) } as ServerStore, { token: TOKEN, port: 0 });
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r));
    const p = (s2.address() as AddressInfo).port;
    const r = await fetch(`http://127.0.0.1:${p}/rpc`, { method: 'POST', headers: auth({ 'content-type': 'application/json' }), body: JSON.stringify({ method: 'listReminders', args: [] }) });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ ok: false, error: 'internal error' });
    expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
    spy.mockRestore();
    s2.closeAllConnections();
    await new Promise((res) => s2.close(res));
  });
});

describe('config route', () => {
  const post = (body: unknown) =>
    fetch(`${base}/config`, { method: 'POST', headers: auth({ 'content-type': 'application/json' }), body: JSON.stringify(body) });

  it('GET returns dbPath', async () => {
    const r = await fetch(`${base}/config`, { headers: auth() });
    expect(await r.json()).toEqual({ dbPath: store.getDbPath() });
  });

  it('relative path is 400 and the DB keeps working', async () => {
    const before = store.getDbPath();
    const r = await post({ dbPath: 'relative/x.db' });
    expect(r.status).toBe(400);
    const j = await r.json();
    expect(j.ok).toBe(false);
    expect(typeof j.error).toBe('string');
    expect((await post({ dbPath: 5 })).status).toBe(400);
    expect(store.getDbPath()).toBe(before);
    expect((await rpc('insertSession', [sess()])).status).toBe(200);
  });

  it('valid path switches the database', async () => {
    await mkdir(join(dir, 'other'));
    const target = join(dir, 'other', 'n.db');
    const r = await post({ dbPath: target });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, dbPath: target });
    expect(store.getDbPath()).toBe(target);
  });
});

describe('token secrecy', () => {
  it('never appears in responses or console output', async () => {
    const spies = (['log', 'error', 'warn', 'info'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
    const bodies: string[] = [];
    for (const [p, init] of [
      ['/health', { headers: auth() }],
      ['/health', {}],
      ['/config', { headers: auth() }],
      ['/nope', { headers: auth() }],
      ['/rpc', { method: 'POST', headers: auth({ 'content-type': 'application/json' }), body: '{bad' }],
    ] as [string, RequestInit][]) {
      bodies.push(await (await fetch(`${base}${p}`, init)).text());
    }
    expect(bodies.join('')).not.toContain(TOKEN);
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain(TOKEN);
    spies.forEach((s) => s.mockRestore());
  });
});

describe('requestId', () => {
  it('same requestId twice returns the same id, one row', async () => {
    const a = await (await rpc('insertSession', [sess({ requestId: 'req-1' })])).json();
    const b = await (await rpc('insertSession', [sess({ requestId: 'req-1' })])).json();
    expect(b.result).toBe(a.result);
    const r1 = await (await rpc('insertReminder', [rem({ requestId: 'req-1' })])).json();
    const r2 = await (await rpc('insertReminder', [rem({ requestId: 'req-1' })])).json();
    expect(r2.result).toBe(r1.result);
    const open = await (await rpc('openSessions', ['c1'])).json();
    expect(open.result).toHaveLength(1);
  });

  it('rejects malformed requestId with 400', async () => {
    for (const requestId of ['', 'a b', 'x'.repeat(65), 5, "a';--"]) {
      expect((await rpc('insertSession', [sess({ requestId })])).status).toBe(400);
    }
  });
});

describe('importRows', () => {
  const isess = (o = {}) => ({ url: 'https://a.com/x', domain: 'a.com', title: 'A', startTs: 10, endTs: 20, ...o });
  const irem = (o = {}) => ({
    targetUrl: 'https://a.com', goalMs: 1000, awayMs: 500, createdTs: 10, endedTs: 30, focusedMs: 900, achieved: true, ...o,
  });
  const imp = async (rows: unknown, clientId: unknown = 'legacy-c') => rpc('importRows', [rows, clientId]);

  it('importing the same rows twice yields no duplicates', async () => {
    const rows = { sessions: [isess(), isess({ startTs: 30, endTs: 40 })], reminders: [irem()] };
    const a = await (await imp(rows)).json();
    expect(a).toEqual({ ok: true, result: { inserted: 3, skipped: 0 }, db: store.getDbId() });
    const b = await (await imp(rows)).json();
    expect(b).toEqual({ ok: true, result: { inserted: 0, skipped: 3 }, db: store.getDbId() });
    const s = await (await rpc('sessionsInRange', [0, 100])).json();
    expect(s.result).toHaveLength(2);
    expect(s.result[0]).toMatchObject({ url: 'https://a.com/x', startTs: 10, endTs: 20 });
    const r = await (await rpc('listReminders', [])).json();
    expect(r.result).toHaveLength(1);
    expect(r.result[0]).toMatchObject({ achieved: true, focusedMs: 900, endedTs: 30 });
  });

  it('the natural key is per client and does not block live inserts', async () => {
    const rows = { sessions: [isess()], reminders: [irem()] };
    expect((await (await imp(rows, 'c-a')).json()).result).toEqual({ inserted: 2, skipped: 0 });
    expect((await (await imp(rows, 'c-b')).json()).result).toEqual({ inserted: 2, skipped: 0 });
    // A live insert with the same start/url is still accepted.
    expect((await rpc('insertSession', [{ ...isess(), clientId: 'c-a' }])).status).toBe(200);
    expect((await (await rpc('sessionsInRange', [0, 100])).json()).result).toHaveLength(3);
  });

  it('imported rows belong to the client and are never open', async () => {
    await imp({ sessions: [isess()], reminders: [irem()] }, 'c-a');
    expect((await (await rpc('openSessions', ['c-a'])).json()).result).toEqual([]);
    expect((await (await rpc('openReminders', ['c-a'])).json()).result).toEqual([]);
  });

  it('rejects invalid input with 400 and imports nothing', async () => {
    const bad: unknown[][] = [
      [],
      [{ sessions: [], reminders: [] }],
      [{ sessions: [] }, 'c'],
      [{ sessions: 'x', reminders: [] }, 'c'],
      [{ sessions: [], reminders: [] }, ''],
      [{ sessions: [isess({ endTs: null })], reminders: [] }, 'c'],
      [{ sessions: [isess({ endTs: 5 })], reminders: [] }, 'c'],
      [{ sessions: [isess({ url: 'x'.repeat(4097) })], reminders: [] }, 'c'],
      [{ sessions: [isess(), isess({ startTs: -1 })], reminders: [] }, 'c'],
      [{ sessions: [], reminders: [irem({ endedTs: null })] }, 'c'],
      [{ sessions: [], reminders: [irem({ goalMs: 0 })] }, 'c'],
      [{ sessions: [], reminders: [irem({ achieved: 1 })] }, 'c'],
      [{ sessions: Array.from({ length: 5001 }, () => 1), reminders: [] }, 'c'],
    ];
    for (const args of bad) {
      const r = await rpc('importRows', args);
      expect(r.status, JSON.stringify(args).slice(0, 80)).toBe(400);
    }
    expect((await (await rpc('sessionsInRange', [0, 1e15])).json()).result).toEqual([]);
  });

  it('a failing row rolls back the whole request', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const orig = store.importRows.bind(store);
    // Bad row passes HTTP validation but fails in the database (NOT NULL title).
    const r = await store
      .importRows({ sessions: [isess(), { ...isess({ startTs: 99 }), title: null as unknown as string }], reminders: [] }, 'c')
      .catch((e: unknown) => e);
    expect(r).toBeInstanceOf(Error);
    expect(await store.sessionsInRange(0, 1000)).toEqual([]);
    // Store still usable afterwards.
    expect(await orig({ sessions: [isess()], reminders: [] }, 'c')).toEqual({ inserted: 1, skipped: 0 });
    spy.mockRestore();
  });
});
