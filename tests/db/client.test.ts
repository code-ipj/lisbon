import { describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { createDbClient, type DbRequest, type DbResponse } from '../../src/core/db/client';
import { createDbHandler } from '../../src/core/db/owner';
import { openDb } from '../../src/core/db/db-worker';
import { migrate } from '../../src/core/db/schema';
import { insertSession, openSessions } from '../../src/core/db/queries';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('db client queueing', () => {
  it('holds requests until ready, then flushes them in order', async () => {
    const gate = deferred();
    const sent: DbRequest[] = [];
    const client = createDbClient({
      ready: () => gate.promise,
      transport: async (req) => {
        sent.push(req);
        return { ok: true, rows: req.type === 'query' ? [{ n: 1 }] : [] };
      },
    });
    const p1 = client.exec('INSERT 1', [1]);
    const p2 = client.all('SELECT 2');
    const p3 = client.exec('INSERT 3');
    await tick();
    expect(sent).toEqual([]); // nothing leaks before ready

    gate.resolve();
    expect(await p2).toEqual([{ n: 1 }]);
    await Promise.all([p1, p3]);
    expect(sent.map((r) => (r as { sql: string }).sql)).toEqual(['INSERT 1', 'SELECT 2', 'INSERT 3']);
    expect(sent.map((r) => r.type)).toEqual(['write', 'query', 'write']);
  });

  it('sends immediately once ready', async () => {
    const sent: DbRequest[] = [];
    const client = createDbClient({
      ready: async () => {},
      transport: async (r) => (sent.push(r), { ok: true, rows: [] }),
    });
    await client.exec('X');
    await client.exec('Y');
    expect(sent).toHaveLength(2);
  });

  it('retries readiness when the owner is not up yet; nothing is dropped', async () => {
    let attempts = 0;
    const sent: DbRequest[] = [];
    const client = createDbClient({
      retryMs: 1,
      ready: async () => {
        if (++attempts < 3) throw new Error('offscreen not ready');
      },
      transport: async (r) => (sent.push(r), { ok: true, rows: [] }),
    });
    await client.exec('X');
    expect(attempts).toBe(3);
    expect(sent).toHaveLength(1);
  });

  it('rejects the caller when the owner reports an error', async () => {
    const client = createDbClient({
      ready: async () => {},
      transport: async () => ({ ok: false, error: 'boom' }),
    });
    await expect(client.exec('X')).rejects.toThrow('boom');
  });

  it('on a transport failure re-runs ready once and re-sends the request', async () => {
    let readyCalls = 0;
    let sends = 0;
    const client = createDbClient({
      retryMs: 1,
      ready: async () => void readyCalls++,
      transport: async () => {
        if (++sends === 1) throw new Error('Receiving end does not exist');
        return { ok: true, rows: [{ a: 1 }] };
      },
    });
    expect(await client.all('SELECT 1')).toEqual([{ a: 1 }]);
    expect(readyCalls).toBe(2);
    expect(sends).toBe(2);
  });
});

describe('db handler (owner side) + client end to end', () => {
  it('round-trips through the handler, serialises, and normalises bigint', async () => {
    const owner = await openDb({ path: ':memory:', connect });
    await migrate(owner);
    const handler = createDbHandler(owner);
    const client = createDbClient({
      ready: async () => {},
      // JSON round trip mimics chrome.runtime.sendMessage serialisation
      transport: async (req) => JSON.parse(JSON.stringify(await handler(JSON.parse(JSON.stringify(req))))) as DbResponse,
    });
    const id = await insertSession(client, { url: 'https://a.com', domain: 'a.com', title: 'A', startTs: 5, endTs: null, clientId: 'c' });
    expect(id).toBe(1);
    expect(await openSessions(client, 'c')).toEqual([{ id: 1, startTs: 5 }]);
  });

  it('returns ok:false for bad sql instead of throwing, and ping is answered', async () => {
    const owner = await openDb({ path: ':memory:', connect });
    const handler = createDbHandler(owner);
    const bad = await handler({ type: 'write', sql: 'NOT SQL' });
    expect(bad.ok).toBe(false);
    expect(await handler({ type: 'ping' })).toEqual({ ok: true, rows: [] });
  });
});

describe('db client readiness cap', () => {
  it('rejects queued requests with a clear error when the owner never becomes ready, then recovers', async () => {
    let attempts = 0;
    let up = false;
    const client = createDbClient({
      retryMs: 1,
      maxAttempts: 5,
      ready: async () => {
        attempts++;
        if (!up) throw new Error('nope');
      },
      transport: async () => ({ ok: true, rows: [] }),
    });
    const p1 = client.exec('X');
    const p2 = client.all('Y');
    await expect(p1).rejects.toThrow(/did not become ready after 5 attempts: nope/);
    await expect(p2).rejects.toThrow(/did not become ready/);
    expect(attempts).toBe(5);
    up = true;
    await expect(client.exec('Z')).resolves.toBeUndefined(); // a later request retries afresh
  });
});
