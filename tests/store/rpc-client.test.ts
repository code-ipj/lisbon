import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBuffer } from '../../src/core/store/buffer';
import { createRpcStore } from '../../src/core/store/rpc-client';
import { settingsListenerCount } from '../../src/core/store/settings';
import { StoreUnavailableError, type KvStorage } from '../../src/core/store/types';

const TOKEN = 'secrettoken123';
const settings = { url: 'http://127.0.0.1:27183', token: TOKEN, clientId: 'c1' };

function mem(): KvStorage {
  const data = new Map<string, unknown>();
  return {
    async get(k) {
      return data.get(k);
    },
    async set(k, v) {
      data.set(k, structuredClone(v));
    },
  };
}

type Call = { method: string; args: unknown[]; headers: Record<string, string>; url: string; db?: string };

/** Programmable fake server. */
function fakeServer() {
  const calls: Call[] = [];
  const state = {
    mode: 'up' as 'up' | 'down' | '401' | '403' | '500' | '400' | '413',
    nextId: 100,
    failAfter: -1, // number of successful calls before going down
    handler: undefined as undefined | ((c: Call) => unknown),
    /** Apply the request but lose the response (network error) once. */
    loseResponseOnce: false,
    /** If set, awaited before answering (to force interleavings). */
    gate: undefined as undefined | ((c: Call) => Promise<void> | undefined),
    rows: new Map<string, number>(),
    closed: [] as number[][],
    /** Database id reported with every answer; undefined = an old server that reports none. */
    db: undefined as string | undefined,
  };
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const call: Call = { method: body.method, args: body.args, headers, url, db: body.db };
    if (state.failAfter === 0) {
      state.mode = 'down';
      state.failAfter = -1;
    }
    if (state.failAfter > 0) state.failAfter--;
    const json = (status: number, b: unknown) =>
      new Response(
        JSON.stringify(status === 200 && state.db !== undefined && b && typeof b === 'object' ? { ...b, db: state.db, dbId: state.db } : b),
        { status, headers: { 'content-type': 'application/json' } },
      );
    if (state.mode === 'down') throw new TypeError('fetch failed');
    calls.push(call);
    if (url.endsWith('/health')) {
      if (state.mode === '401') return json(401, { ok: false, error: 'unauthorized' });
      if (state.mode === '403') return json(403, { ok: false, error: 'forbidden' });
      if (state.mode === '500') return json(500, { ok: false, error: 'boom' });
      return json(200, { ok: true, version: '1', dbPath: '/x.db' });
    }
    if (state.mode === '401') return json(401, { ok: false, error: 'unauthorized' });
    if (state.mode === '403') return json(403, { ok: false, error: 'forbidden' });
    if (state.mode === '500') return json(500, { ok: false, error: 'boom' });
    if (state.mode === '400') return json(400, { ok: false, error: 'invalid args' });
    if (state.mode === '413') return json(413, { ok: false, error: 'payload too large' });
    if (call.db !== undefined && state.db !== undefined && call.db !== state.db) {
      return json(409, { ok: false, error: 'database changed', db: state.db });
    }
    if (state.handler) return json(200, { ok: true, result: state.handler(call) });
    if (state.gate) await state.gate(call);
    if (call.method.startsWith('insert')) {
      const o = call.args[0] as { clientId: string; requestId?: string };
      const key = `${o.clientId}|${o.requestId}`;
      let id = o.requestId ? state.rows.get(key) : undefined;
      if (id === undefined) {
        id = state.nextId++;
        state.rows.set(o.requestId ? key : `anon${id}`, id);
      }
      if (state.loseResponseOnce) {
        state.loseResponseOnce = false;
        throw new TypeError('connection reset');
      }
      return json(200, { ok: true, result: id });
    }
    if (call.method === 'closeSession') state.closed.push(call.args as number[]);
    const r = call.method.startsWith('insert') ? state.nextId++ : call.method.startsWith('close') || call.method.startsWith('complete') ? null : [];
    return json(200, { ok: true, result: r });
  }) as unknown as typeof fetch;
  return { calls, state, fetch: fetchFn };
}

function setup(over: Partial<typeof settings> = {}, storage: KvStorage = mem()) {
  const srv = fakeServer();
  const onDrop = vi.fn();
  const sleeps: number[] = [];
  let release: (() => void)[] = [];
  const sleep = (ms: number) => {
    sleeps.push(ms);
    return new Promise<void>((r) => release.push(r));
  };
  const cur = { ...settings, ...over };
  const mk = (st = storage) =>
    createRpcStore({
      getSettings: async () => cur,
      fetch: srv.fetch,
      buffer: createBuffer(st, 5000, onDrop),
      sleep,
      onDrop,
    });
  const tick = async () => {
    const r = release;
    release = [];
    r.forEach((f) => f());
    for (let i = 0; i < 300; i++) await Promise.resolve();
  };
  const settle = async () => {
    for (let i = 0; i < 300; i++) await Promise.resolve();
  };
  return { srv, store: mk(), mk, storage, onDrop, sleeps, tick, settle, cur };
}

const sess = { url: 'https://a', domain: 'a', title: 't', startTs: 1, endTs: null };
const rem = { targetUrl: 'https://a', goalMs: 1, awayMs: 1, createdTs: 1, endedTs: null, focusedMs: 0, achieved: null };

describe('rpc store: live path', () => {
  it('sends auth + json headers, clientId from settings, returns the result', async () => {
    const { srv, store } = setup();
    const id = await store.insertSession(sess);
    expect(id).toBe(100);
    expect((srv.calls[0]!.args[0] as { requestId: string }).requestId).toMatch(/^[0-9a-f-]{36}$/);
    const c = srv.calls[0]!;
    expect(c.url).toBe('http://127.0.0.1:27183/rpc');
    expect(c.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(c.headers['Content-Type']).toBe('application/json');
    expect(c.method).toBe('insertSession');
    expect((c.args[0] as { clientId: string }).clientId).toBe('c1');
    expect(await store.status()).toBe('ok');
  });

  it('keeps a caller-provided clientId; insertReminder gets one too', async () => {
    const { srv, store } = setup();
    await store.insertSession({ ...sess, clientId: 'mine' });
    await store.insertReminder(rem);
    expect((srv.calls[0]!.args[0] as { clientId: string }).clientId).toBe('mine');
    expect((srv.calls[1]!.args[0] as { clientId: string }).clientId).toBe('c1');
  });

  it('completeReminder sends null for a missing endedTs, then the clientId; closeSession sends the clientId', async () => {
    const { srv, store } = setup();
    await store.completeReminder(1, true, 50);
    await store.completeReminder(2, false, 5, null as unknown as undefined);
    await store.completeReminder(3, false, 5, 999);
    await store.closeSession(4, 7);
    expect(srv.calls[0]!.args).toEqual([1, true, 50, null, 'c1']);
    expect(srv.calls[1]!.args).toEqual([2, false, 5, null, 'c1']);
    expect(srv.calls[2]!.args).toEqual([3, false, 5, 999, 'c1']);
    expect(srv.calls[3]!.args).toEqual([4, 7, 'c1']);
  });

  it('without a clientId closes keep the old shape', async () => {
    const { srv, store } = setup({ clientId: undefined });
    await store.completeReminder(1, true, 50);
    await store.closeSession(4, 7);
    expect(srv.calls[0]!.args).toEqual([1, true, 50]);
    expect(srv.calls[1]!.args).toEqual([4, 7]);
  });

  it('reads pass through', async () => {
    const { srv, store } = setup();
    srv.state.handler = () => [{ id: 1 }];
    expect(await store.sessionsInRange(1, 2)).toEqual([{ id: 1 }]);
    expect(await store.openSessions('c1')).toEqual([{ id: 1 }]);
    expect(srv.calls.map((c) => c.method)).toEqual(['sessionsInRange', 'openSessions']);
  });
});

describe('rpc store: reads never buffer', () => {
  it('unreachable -> StoreUnavailableError(status unreachable)', async () => {
    const { srv, store } = setup();
    srv.state.mode = 'down';
    const e = await store.listReminders().catch((x) => x);
    expect(e).toBeInstanceOf(StoreUnavailableError);
    expect(e.status).toBe('unreachable');
    expect(await store.status()).toBe('unreachable');
  });

  it('401 -> unauthorized', async () => {
    const { srv, store } = setup();
    srv.state.mode = '401';
    const e = await store.openReminders('c1').catch((x) => x);
    expect(e).toBeInstanceOf(StoreUnavailableError);
    expect(e.status).toBe('unauthorized');
    expect(await store.status()).toBe('unauthorized');
  });

  it('5xx on a read throws unreachable; nothing buffered', async () => {
    const { srv, store, storage } = setup();
    srv.state.mode = '500';
    await expect(store.sessionsInRange(0, 1)).rejects.toMatchObject({ status: 'unreachable' });
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('thrown errors never contain the token', async () => {
    const { srv, store } = setup();
    for (const m of ['down', '401', '500', '400'] as const) {
      srv.state.mode = m;
      const e = await store.listReminders().catch((x) => x);
      expect(String(e.message)).not.toContain(TOKEN);
      expect(String(e.stack)).not.toContain(TOKEN);
    }
  });
});

describe('rpc store: writes buffer', () => {
  it('network error buffers, resolves with negative temp ids, ids unique and persisted', async () => {
    const { srv, store, mk, storage } = setup();
    srv.state.mode = 'down';
    const a = await store.insertSession(sess);
    const b = await store.insertReminder(rem);
    expect(a).toBeLessThan(0);
    expect(b).toBeLessThan(0);
    expect(a).not.toBe(b);
    await store.closeSession(a, 5);
    await store.completeReminder(b, true, 3);
    expect(await createBuffer(storage).size()).toBe(4);
    const c = await mk().insertSession(sess);
    expect(c).toBeLessThan(0);
    expect([a, b]).not.toContain(c);
  });

  it('5xx buffers', async () => {
    const { srv, store, storage } = setup();
    srv.state.mode = '500';
    await store.closeSession(1, 2);
    expect(await createBuffer(storage).size()).toBe(1);
    expect(await store.status()).toBe('unreachable');
  });

  it('401 and 403 buffer and status reports unauthorized', async () => {
    for (const m of ['401', '403'] as const) {
      const { srv, store, storage } = setup();
      srv.state.mode = m;
      await expect(store.closeSession(1, 2)).resolves.toBeUndefined();
      expect(await createBuffer(storage).size()).toBe(1);
      expect(await store.status()).toBe('unauthorized');
    }
  });

  it('400 is not buffered and rejects', async () => {
    const { srv, store, storage } = setup();
    srv.state.mode = '400';
    await expect(store.insertSession(sess)).rejects.toThrow(/invalid/i);
    await expect(store.closeSession(1, 2)).rejects.toThrow();
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('empty token: buffers, status unconfigured, fetch never called', async () => {
    const { srv, store, storage } = setup({ token: '' });
    const id = await store.insertSession(sess);
    expect(id).toBeLessThan(0);
    await store.flush();
    expect(await store.status()).toBe('unconfigured');
    expect(srv.calls.length).toBe(0);
    expect(await createBuffer(storage).size()).toBe(1);
    await expect(store.listReminders()).rejects.toMatchObject({ status: 'unconfigured' });
  });

  it('non-local url in settings is treated as unconfigured, no fetch', async () => {
    const { srv, store } = setup({ url: 'http://evil.example' });
    await store.closeSession(1, 1);
    expect(srv.calls.length).toBe(0);
    expect(await store.status()).toBe('unconfigured');
  });
});

describe('rpc store: flush', () => {
  it('replays in order with temp id mapping after reconnect, resolves status ok', async () => {
    const { srv, store, storage, tick } = setup();
    srv.state.mode = 'down';
    const s = await store.insertSession(sess);
    expect(s).toBe(-1);
    await store.closeSession(-1, 50);
    const r = await store.insertReminder(rem);
    await store.completeReminder(r, true, 9);
    srv.state.mode = 'up';
    await tick();
    await store.flush();
    expect(srv.calls.map((c) => c.method)).toEqual(['insertSession', 'closeSession', 'insertReminder', 'completeReminder']);
    expect(srv.calls[1]!.args).toEqual([100, 50, 'c1']);
    expect(srv.calls[3]!.args).toEqual([101, true, 9, null, 'c1']);
    expect(await createBuffer(storage).size()).toBe(0);
    expect(await store.status()).toBe('ok');
  });

  it('a temp id held by the caller still resolves after the buffer drained', async () => {
    const { srv, store } = setup();
    srv.state.mode = 'down';
    const t = await store.insertSession(sess);
    srv.state.mode = 'up';
    await store.flush();
    srv.calls.length = 0;
    await store.closeSession(t, 77);
    expect(srv.calls[0]!.args).toEqual([100, 77, 'c1']);
  });

  it('orphan temp id with no known insert is dropped and reported (live write)', async () => {
    const { srv, store, onDrop } = setup();
    await store.closeSession(-42, 1);
    expect(srv.calls.length).toBe(0);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });

  it('removes an entry only after the server answered ok (nothing replayed twice across a restart mid-flush)', async () => {
    const { srv, store, mk, storage, tick } = setup();
    srv.state.mode = 'down';
    await store.insertSession(sess); // -1
    await store.closeSession(-1, 5);
    await store.insertSession(sess); // -2
    await store.closeSession(-2, 6);
    srv.state.mode = 'up';
    srv.state.failAfter = 2; // insert + close succeed, then down
    await store.flush();
    expect(srv.calls.map((c) => c.method)).toEqual(['insertSession', 'closeSession']);
    expect(await createBuffer(storage).size()).toBe(2);
    // "service worker restart": fresh instance, server back
    srv.state.mode = 'up';
    const store2 = mk();
    await tick();
    await store2.flush();
    expect(srv.calls.map((c) => c.method)).toEqual(['insertSession', 'closeSession', 'insertSession', 'closeSession']);
    expect(srv.calls[3]!.args).toEqual([101, 6, 'c1']);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('mapping persisted: close(-1) after restart mid-flush uses the real id', async () => {
    const { srv, store, mk } = setup();
    srv.state.mode = 'down';
    await store.insertSession(sess);
    await store.closeSession(-1, 5);
    srv.state.mode = 'up';
    srv.state.failAfter = 1;
    await store.flush();
    srv.state.mode = 'up';
    await mk().flush();
    expect(srv.calls[1]!.args).toEqual([100, 5, 'c1']);
  });

  it('concurrent flush calls share one run', async () => {
    const { srv, store } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    await store.closeSession(2, 2);
    srv.state.mode = 'up';
    const [a, b] = [store.flush(), store.flush()];
    await Promise.all([a, b]);
    expect(srv.calls.length).toBe(2);
    const p1 = store.flush();
    const p2 = store.flush();
    expect(p1).toBe(p2);
    await p1;
  });

  it('stops at the first transient failure and keeps the rest', async () => {
    const { srv, store, storage } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    await store.closeSession(2, 2);
    await store.flush();
    expect(srv.calls.length).toBe(0);
    expect(await createBuffer(storage).size()).toBe(2);
    expect(await store.status()).toBe('unreachable');
  });

  it('a 400 on replay drops that entry (onDrop) and continues', async () => {
    const { srv, store, storage, onDrop } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    await store.closeSession(2, 2);
    srv.state.mode = 'up';
    srv.state.handler = (c) => {
      if ((c.args[0] as number) === 1) throw new Error('unused');
      return null;
    };
    // make first call a 400
    const real = srv.fetch;
    let n = 0;
    const wrapped = (async (u: unknown, i?: RequestInit) => {
      if (n++ === 0) return new Response(JSON.stringify({ ok: false, error: 'invalid args' }), { status: 400 });
      return real(u as never, i);
    }) as unknown as typeof fetch;
    const { createRpcStore } = await import('../../src/core/store/rpc-client');
    const s2 = createRpcStore({
      getSettings: async () => settings,
      fetch: wrapped,
      buffer: createBuffer(storage, 5000, onDrop),
      onDrop,
      sleep: () => new Promise(() => {}),
    });
    await s2.flush();
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('orphan close (insert dropped by cap) is dropped on replay and reported', async () => {
    const storage = mem();
    const onDrop = vi.fn();
    const srv = fakeServer();
    const buffer = createBuffer(storage, 3, onDrop);
    const { createRpcStore } = await import('../../src/core/store/rpc-client');
    const store = createRpcStore({ getSettings: async () => settings, fetch: srv.fetch, buffer, onDrop, sleep: () => new Promise(() => {}) });
    srv.state.mode = 'down';
    await store.insertSession(sess); // -1, will be dropped
    await store.closeSession(-1, 5);
    await store.closeSession(10, 5);
    await store.closeSession(11, 5); // pushes out insert
    expect(onDrop).toHaveBeenCalledTimes(1);
    srv.state.mode = 'up';
    await store.flush();
    expect(srv.calls.map((c) => c.args[0])).toEqual([10, 11]);
    expect(onDrop).toHaveBeenCalledTimes(2); // orphan close reported
  });
});

describe('rpc store: backoff and ordering', () => {
  it('schedules backoff 1s doubling to a 60s cap, one timer at a time', async () => {
    const { srv, store, sleeps, tick } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1); // buffers + schedules
    for (let i = 0; i < 9; i++) await tick();
    expect(sleeps.slice(0, 8)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  });

  it('backoff resets after success', async () => {
    const { srv, store, sleeps, tick } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    await tick();
    await tick();
    srv.state.mode = 'up';
    await tick();
    srv.state.mode = 'down';
    const before = sleeps.length;
    await store.closeSession(2, 2);
    expect(sleeps[0]).toBe(1000);
    expect(sleeps.length).toBe(before + 1);
    expect(sleeps[before]).toBe(1000);
  });

  it('timer-driven retry flushes once the server is back', async () => {
    const { srv, store, storage, tick } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    srv.state.mode = 'up';
    await tick();
    expect(srv.calls.length).toBe(1);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('empty-token: no retry timer', async () => {
    const { store, sleeps } = setup({ token: '' });
    await store.closeSession(1, 1);
    await store.flush();
    expect(sleeps.length).toBe(0);
  });

  it('a live write while entries are pending is appended behind them and flush triggered', async () => {
    const { srv, store, storage, settle } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    srv.state.mode = 'up';
    const id = await store.insertSession(sess);
    expect(id).toBeLessThan(0);
    await settle();
    expect(srv.calls.map((c) => c.method)).toEqual(['closeSession', 'insertSession']);
    expect(await createBuffer(storage).size()).toBe(0);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {});

describe('rpc store: idempotency and races', () => {
  it('commit-then-timeout: retry reuses requestId, exactly one row, close lands on it', async () => {
    const { srv, store, storage } = setup();
    srv.state.loseResponseOnce = true;
    const tmp = await store.insertSession(sess); // applied by server, response lost
    expect(tmp).toBeLessThan(0);
    expect(srv.state.rows.size).toBe(1);
    await store.closeSession(tmp, 9);
    await store.flush();
    expect(srv.state.rows.size).toBe(1);
    const ids = srv.calls.filter((c) => c.method === 'insertSession').map((c) => (c.args[0] as { requestId: string }).requestId);
    expect(ids.length).toBe(2);
    expect(ids[0]).toBe(ids[1]);
    expect(srv.state.closed).toEqual([[100, 9, 'c1']]);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('requestId persisted with the buffered entry survives a restart', async () => {
    const { srv, store, mk, storage } = setup();
    srv.state.mode = 'down';
    await store.insertReminder(rem);
    const stored = (await createBuffer(storage).list())[0]!.args[0] as { requestId: string };
    srv.state.mode = 'up';
    await mk().flush();
    expect((srv.calls[0]!.args[0] as { requestId: string }).requestId).toBe(stored.requestId);
  });

  it('race (a): closeSession(-1) while flush has insert(-1) in flight is queued and lands on the real id', async () => {
    const { srv, store, storage } = setup();
    srv.state.mode = 'down';
    const tmp = await store.insertSession(sess);
    expect(tmp).toBe(-1);
    srv.state.mode = 'up';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    srv.state.gate = (c) => (c.method === 'insertSession' ? gate : undefined);
    const f = store.flush();
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(srv.calls.map((c) => c.method)).toEqual(['insertSession']); // in flight
    await store.closeSession(-1, 7); // must not be sent with -1
    expect(srv.calls.some((c) => c.method === 'closeSession')).toBe(false);
    release();
    await f;
    await store.flush();
    expect(srv.state.closed).toEqual([[100, 7, 'c1']]);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('race (b): buffer drains between check and send; a mapped temp id is never transmitted', async () => {
    const { srv, store } = setup();
    srv.state.mode = 'down';
    const tmp = await store.insertSession(sess);
    srv.state.mode = 'up';
    const [p1, p2] = [store.flush(), store.closeSession(tmp, 3)];
    await Promise.all([p1, p2]);
    await store.flush();
    for (const c of srv.calls) if (c.method === 'closeSession') expect((c.args[0] as number) > 0).toBe(true);
    expect(srv.state.closed).toEqual([[100, 3, 'c1']]);
  });

  it('never transmits a non-positive id even if routed to send', async () => {
    const { srv, store } = setup();
    await store.closeSession(0, 1);
    expect(srv.calls.some((c) => c.method === 'closeSession')).toBe(false);
  });

  it('restart mid-flush AFTER server ok but before removal: replay is deduplicated by requestId', async () => {
    const { srv, store, mk, storage } = setup();
    srv.state.mode = 'down';
    await store.insertSession(sess);
    await store.closeSession(-1, 5);
    srv.state.mode = 'up';
    // storage fails once when removing the acked entry => simulated crash after server ok
    const real = storage.set.bind(storage);
    let armed = false;
    srv.state.gate = (c) => {
      if (c.method === 'insertSession') armed = true;
      return undefined;
    };
    storage.set = async (k, v) => {
      if (armed) {
        armed = false;
        throw new Error('worker killed');
      }
      return real(k, v);
    };
    await store.flush(); // run ends in failure, entry still buffered
    storage.set = real;
    expect(await createBuffer(storage).size()).toBe(2);
    await mk().flush();
    expect(srv.state.rows.size).toBe(1); // one row despite two insert requests
    expect(srv.state.closed).toEqual([[100, 5, 'c1']]);
  });

  it('other 4xx on a write is buffered and reported unreachable', async () => {
    const { srv, store, storage } = setup();
    const real = srv.fetch;
    const f404 = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    const { createRpcStore } = await import('../../src/core/store/rpc-client');
    const s2 = createRpcStore({ getSettings: async () => settings, fetch: f404, buffer: createBuffer(storage), sleep: () => new Promise(() => {}) });
    await expect(s2.closeSession(1, 1)).resolves.toBeUndefined();
    expect(await createBuffer(storage).size()).toBe(1);
    expect(await s2.hasPending()).toBe(true);
    void real;
  });

  it('title is truncated to 4096 chars', async () => {
    const { srv, store } = setup();
    await store.insertSession({ ...sess, title: 'x'.repeat(10000) });
    expect((srv.calls[0]!.args[0] as { title: string }).title.length).toBe(4096);
  });

  it('status re-probes /health when not ok and after 30s', async () => {
    let t = 0;
    const srv = fakeServer();
    const store = createRpcStore({ getSettings: async () => settings, fetch: srv.fetch, buffer: createBuffer(mem()), now: () => t });
    srv.state.mode = 'down';
    expect(await store.status()).toBe('unreachable');
    srv.state.mode = 'up';
    expect(await store.status()).toBe('ok'); // re-probed although cached state was not ok
    const n = srv.calls.length;
    expect(await store.status()).toBe('ok');
    expect(srv.calls.length).toBe(n); // cached
    t = 31_000;
    srv.state.mode = '401';
    expect(await store.status()).toBe('unauthorized');
  });

  it('status() gives up on a hung /health probe and reports unreachable', async () => {
    const hung: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError')));
      });
    const store = createRpcStore({ getSettings: async () => settings, fetch: hung, buffer: createBuffer(mem()), probeTimeoutMs: 20 });
    expect(await store.status()).toBe('unreachable');
  });

  it('settingsChanged clears unconfigured and flushes', async () => {
    const srv = fakeServer();
    const cur = { ...settings, token: '' };
    const store = createRpcStore({ getSettings: async () => cur, fetch: srv.fetch, buffer: createBuffer(mem()), sleep: () => new Promise(() => {}) });
    await store.closeSession(1, 1);
    expect(await store.status()).toBe('unconfigured');
    cur.token = TOKEN;
    await store.settingsChanged();
    expect(srv.state.closed).toEqual([[1, 1, 'c1']]);
    expect(await store.status()).toBe('ok');
    expect(await store.hasPending()).toBe(false);
  });
});

describe('rpc store: round 2', () => {
  it.each([0, 1.5, NaN, -1.5, Infinity])('invalid id %s is dropped, never wedges the queue', async (bad) => {
    const { srv, store, storage, onDrop } = setup();
    srv.state.mode = 'down';
    await store.insertSession(sess); // something pending so ordering matters
    await expect(store.closeSession(bad, 1)).resolves.toBeUndefined();
    await expect(store.completeReminder(bad, true, 1)).resolves.toBeUndefined();
    expect(onDrop).toHaveBeenCalledTimes(2);
    expect(await createBuffer(storage).size()).toBe(1);
    srv.state.mode = 'up';
    await store.flush();
    expect(srv.calls.map((c) => c.method)).toEqual(['insertSession']);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('a pre-existing unsendable buffered entry is dropped on replay and the insert behind it still flows', async () => {
    const { srv, store, storage, onDrop } = setup();
    await storage.set('lisbon.buffer', {
      entries: [
        { seq: 1, op: 'closeSession', args: [0, 1] },
        { seq: 2, op: 'insertSession', args: [{ ...sess, clientId: 'c1', requestId: 'r' }], tempId: -1 },
      ],
      seq: 2, temp: -1, idMap: {},
    });
    await store.flush();
    expect(srv.calls.map((c) => c.method)).toEqual(['insertSession']);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('dispose removes the settings listener; no growth across create/dispose', () => {
    const before = settingsListenerCount();
    for (let i = 0; i < 20; i++) {
      const s = createRpcStore({ getSettings: async () => settings, fetch: fakeServer().fetch, buffer: createBuffer(mem()) });
      expect(settingsListenerCount()).toBe(before + 1);
      s.dispose();
    }
    expect(settingsListenerCount()).toBe(before);
  });

  it('dispose stops scheduled retries', async () => {
    const { srv, store, sleeps, tick } = setup();
    srv.state.mode = 'down';
    await store.closeSession(1, 1);
    store.dispose();
    srv.state.mode = 'up';
    await tick();
    expect(srv.calls.length).toBe(0);
    expect(sleeps.length).toBe(1);
  });

  it('storage failure while buffering never rejects; inserts get an unmapped negative id, later close is dropped', async () => {
    const storage = mem();
    const onDrop = vi.fn();
    const srv = fakeServer();
    srv.state.mode = 'down';
    let fail = true;
    const flaky: KvStorage = {
      get: (k) => storage.get(k),
      set: async (k, v) => {
        if (fail) throw new Error('QUOTA_BYTES quota exceeded');
        return storage.set(k, v);
      },
    };
    const store = createRpcStore({
      getSettings: async () => settings, fetch: srv.fetch, buffer: createBuffer(flaky, 5000, onDrop), onDrop, sleep: () => new Promise(() => {}),
    });
    const id = await store.insertSession(sess);
    expect(id).toBeLessThan(0);
    await expect(store.closeSession(5, 1)).resolves.toBeUndefined();
    await expect(store.completeReminder(5, true, 1)).resolves.toBeUndefined();
    expect(onDrop).toHaveBeenCalledTimes(3);
    expect(String(onDrop.mock.calls[0][1])).toMatch(/storage failed/);
    fail = false;
    await expect(store.closeSession(id, 2)).resolves.toBeUndefined();
    expect(onDrop).toHaveBeenCalledTimes(4); // orphan
    expect(await createBuffer(storage).size()).toBe(0);
  });

  it('storage failure in route (empty buffer, server up) also resolves', async () => {
    const onDrop = vi.fn();
    const broken: KvStorage = { get: async () => { throw new Error('boom'); }, set: async () => { throw new Error('boom'); } };
    const store = createRpcStore({ getSettings: async () => settings, fetch: fakeServer().fetch, buffer: createBuffer(broken), onDrop });
    expect(await store.insertReminder(rem)).toBeLessThan(0);
    await expect(store.closeSession(3, 1)).resolves.toBeUndefined();
  });
});

describe('rpc store: default timer', () => {
  it('uses real setTimeout backoff (fake timers), no tight loop while down', async () => {
    vi.useFakeTimers();
    const srv = fakeServer();
    srv.state.mode = 'down';
    let attempts = 0;
    const f = (async (...a: unknown[]) => {
      attempts++;
      return (srv.fetch as unknown as (...x: unknown[]) => Promise<Response>)(...a);
    }) as unknown as typeof fetch;
    const store = createRpcStore({ getSettings: async () => settings, fetch: f, buffer: createBuffer(mem()) });
    await store.closeSession(1, 1);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(attempts).toBe(3);
    srv.state.mode = 'up';
    await vi.advanceTimersByTimeAsync(4000);
    expect(attempts).toBe(4);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts).toBe(4);
    expect(await store.status()).toBe('ok');
  });
});

describe('rpc store: database switches (I1c)', () => {
  it('learns the db id silently the first time and sends it with closes', async () => {
    const { srv, store } = setup();
    const changed = vi.fn();
    const s2 = (store as unknown as { onDbChanged(cb: () => void): void });
    s2.onDbChanged(changed);
    srv.state.db = 'A';
    const id = await store.insertSession(sess);
    await store.closeSession(id, 5);
    await store.completeReminder(9, true, 1);
    expect(srv.calls[1]!.db).toBe('A');
    expect(srv.calls[2]!.db).toBe('A');
    expect(srv.calls[0]!.db).toBeUndefined(); // inserts carry no guard
    expect(changed).not.toHaveBeenCalled();
  });

  it('a 409 drops the close, adopts the new id and reports the change', async () => {
    const { srv, store, onDrop, settle } = setup();
    const changed = vi.fn();
    store.onDbChanged(changed);
    srv.state.db = 'A';
    const id = await store.insertSession(sess);
    srv.state.db = 'B';
    await store.closeSession(id, 5); // id came from A
    await settle();
    expect(srv.calls.filter((c) => c.method === 'closeSession')).toHaveLength(1);
    expect(srv.state.closed).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalled();
    expect(await store.hasPending()).toBe(false);
    await store.closeSession(id, 6); // still stale: never sent again
    expect(srv.calls.filter((c) => c.method === 'closeSession')).toHaveLength(1);
  });

  it('a change seen on any answer makes ids from before it stale; ids issued after it stay valid', async () => {
    const { srv, store, settle } = setup();
    const changed = vi.fn();
    store.onDbChanged(changed);
    srv.state.db = 'A';
    const old = await store.insertSession(sess);
    srv.state.db = 'B';
    const fresh = await store.insertSession(sess); // the answer reveals B
    await settle();
    expect(changed).toHaveBeenCalledTimes(1);
    await store.closeSession(old, 5);
    await store.closeSession(fresh, 6);
    expect(srv.calls.filter((c) => c.method === 'closeSession').map((c) => c.args[0])).toEqual([fresh]);
    const [o] = (srv.state.handler = () => [{ id: 777, startTs: 1 }], await store.openSessions('c1'));
    srv.state.handler = undefined;
    await store.closeSession(o!.id, 7); // ids read after the change are valid too
    expect(srv.calls.filter((c) => c.method === 'closeSession').map((c) => c.args[0])).toEqual([fresh, 777]);
  });

  it('a status probe reveals a change too', async () => {
    const { srv, store, settle } = setup();
    const changed = vi.fn();
    store.onDbChanged(changed);
    srv.state.db = 'A';
    await store.insertSession(sess);
    srv.state.db = 'B';
    await store.settingsChanged(); // drops the cached status
    expect(await store.status()).toBe('ok');
    await settle();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('buffered closes for the old file are dropped on a change; pending inserts still go to the new file', async () => {
    const { srv, store, storage, tick } = setup();
    srv.state.db = 'A';
    const live = await store.insertSession(sess); // 100 in A
    srv.state.mode = 'down';
    await store.closeSession(live, 5); // buffered, real id from A
    const t = await store.insertSession(sess); // buffered insert
    await store.closeSession(t, 6); // buffered close of a temp id
    expect(t).toBeLessThan(0);
    srv.state.mode = 'up';
    srv.state.db = 'B';
    await tick();
    await tick();
    const methods = srv.calls.filter((c) => c.url.endsWith('/rpc')).map((c) => `${c.method}:${c.db ?? '-'}`);
    // the stale close is refused (409) and dropped; the insert and its close land in B
    expect(methods.slice(1)).toEqual(['closeSession:A', 'insertSession:-', 'closeSession:B']);
    expect(await createBuffer(storage).size()).toBe(0);
  });
});

describe('rpc store: size limits (I3)', () => {
  it('clips url, domain and targetUrl like the title, live and buffered', async () => {
    const { srv, store, tick } = setup();
    const long = 'https://a/' + 'x'.repeat(5000);
    await store.insertSession({ ...sess, url: long, domain: 'd'.repeat(5000), title: 't'.repeat(5000) });
    await store.insertReminder({ ...rem, targetUrl: long });
    srv.state.mode = 'down';
    await store.insertSession({ ...sess, url: long });
    await store.insertReminder({ ...rem, targetUrl: long });
    srv.state.mode = 'up';
    await tick();
    const ins = srv.calls.filter((c) => c.method?.startsWith('insert'));
    expect(ins).toHaveLength(4);
    for (const c of ins) {
      const o = c.args[0] as Record<string, string>;
      for (const k of ['url', 'domain', 'title', 'targetUrl']) if (k in o) expect(o[k]!.length).toBeLessThanOrEqual(4096);
    }
    expect((ins[0]!.args[0] as { url: string }).url).toBe(long.slice(0, 4096));
  });

  it('413 is permanent: a live write is not buffered and a buffered entry is dropped', async () => {
    const { srv, store, onDrop, tick, storage } = setup();
    srv.state.mode = '413';
    await expect(store.closeSession(1, 2)).rejects.toThrow();
    expect(await createBuffer(storage).size()).toBe(0);
    srv.state.mode = 'down';
    await store.closeSession(3, 4);
    srv.state.mode = '413';
    await tick();
    expect(await createBuffer(storage).size()).toBe(0);
    expect(onDrop).toHaveBeenCalled();
  });
});
